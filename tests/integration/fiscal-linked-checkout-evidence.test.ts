/** Native synthetic business workflow proof; no deployed gate or changes. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {attachRawComponentToUnit,rawQtyForUnit} from './componentTestFixtures';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('QA actual linked order payment and immutable date gap',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='';
 const product=randomUUID(),unit=randomUUID();
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  await db.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[ids.whA,ids.branchA]);
  await db.query('INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active,category_id) VALUES($1,$2,$3,10,20,true,$4)',[product,'QA kitchen product',ids.branchA,ids.catA]);
  const station=randomUUID();
  await db.query("INSERT INTO public.kitchen_stations(id,branch_id,code,name_ar,name_en,is_active) VALUES($1,$2,'qa-kit','مطبخ اختبار','QA Kitchen',true)",[station,ids.branchA]);
  await db.query('UPDATE public.categories SET kitchen_station_id=$1 WHERE id=$2',[station,ids.catA]);
  await db.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA kitchen unit','ready',$3,10,20,true)",[unit,'QA-KITCHEN-'+unit,ids.branchA]);
  await db.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[product,unit]);
  await db.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,10,10)',[unit,ids.branchA,ids.whA]);
  await attachRawComponentToUnit(db,unit,ids.branchA,ids.whA,10,10);
  await db.query('UPDATE public.settings SET tax_enabled=false,tax_rate=0');
  await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
    VALUES($1,CURRENT_DATE-7,'closed',now()-interval '7 days',jsonb_build_object('sentinel','QA original close'))`,[ids.branchA]);

  org=(await db.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  await db.query("SET LOCAL TIME ZONE 'Africa/Cairo'");
  await db.query("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time','00:00','00:00') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[ids.branchA]);
  await db.query("INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,CURRENT_DATE,CURRENT_DATE::timestamp AT TIME ZONE 'Africa/Cairo') ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at",[ids.branchA]);
  await db.query("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,CURRENT_DATE-30,0)",[ids.branchA,org]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function invoke(query:string,params:unknown[]){
  const r=await runAsPersist(db,ids.users.cashier,query,params);expect(r.error).toBeUndefined();return r.rows[0].r as {success:boolean;order_id:string;sale_id:string;items:unknown[];subtotal:number;discount_amount:number;tax_amount:number;total:number;unsent_quantity:number};
 }
 async function stock(){return rawQtyForUnit(db,unit,ids.branchA,ids.whA);}
 async function create(){
  const cart=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
  const r=await invoke("SELECT public.create_order($1,'takeaway',NULL,NULL,NULL,NULL,$2::jsonb,20,0,'amount',0,20,$3) AS r",[ids.branchA,cart,ids.users.cashier]);
  expect(r,JSON.stringify(r)).toMatchObject({success:true});return r.order_id as string;
 }
 async function pay(order:string,key:string,invoice:string,preview:{items:unknown[];subtotal:number;discount_amount:number;tax_amount:number;total:number}){
  return invoke(`SELECT public.process_sale_idempotent(
    p_client_operation_key := $1,p_invoice_number := $2,p_branch_id := $3,p_warehouse_id := $4,
    p_customer_id := NULL,p_salesperson_id := NULL,p_subtotal := $5,p_discount_amount := $6,
    p_discount_type := 'amount',p_tax_amount := $7,p_bonus_amount := 0,p_total := $8,
    p_paid_amount := $8,p_payment_method := 'cash',p_status := 'completed',p_items := $9::jsonb,p_shift_id := $10,
    p_order_type := 'takeaway',p_table_id := NULL,p_order_id := $11,p_guest_count := NULL
  ) AS r`,[key,invoice,ids.branchA,ids.whA,Number(preview.subtotal),Number(preview.discount_amount),Number(preview.tax_amount),Number(preview.total),JSON.stringify(preview.items),ids.shiftA,order]);
 }
 async function snapshot(order:string,key:string){
  return (await db.query(`SELECT
   (SELECT to_jsonb(o) FROM public.orders o WHERE id=$1) order_row,
   (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM public.order_kitchen_inventory_events e WHERE order_id=$1) events,
   (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM public.sales s WHERE source_order_id=$1) sales,
   (SELECT jsonb_agg(to_jsonb(r)) FROM private.pos_sale_idempotency r WHERE branch_id=$2 AND operation_key=$3) receipts,
   (SELECT md5(jsonb_agg(to_jsonb(c) ORDER BY id)::text) FROM public.daily_closes c WHERE branch_id=$2) old_report,
   (SELECT evidence_revision FROM private.fiscal_period_registry WHERE branch_id=$2) rev`,[order,ids.branchA,key])).rows[0];
 }
 it('actual saved order send and payment settle once; current fiscal stage refuses missing canonical order provenance',async ctx=>{
  if(!available)return ctx.skip();
  const order=await create(),key=randomUUID(),invoice='QA-LINKED-'+randomUUID();
  expect(await stock()).toBe(10);
  const sent=await invoke('SELECT public.send_to_kitchen($1,NULL) AS r',[order]);expect(sent,JSON.stringify(sent)).toMatchObject({success:true});
  expect(await stock()).toBe(9);
  const preview=await invoke('SELECT public.get_order_settlement_preview($1) AS r',[order]);expect(preview.success).toBe(true);expect(Number(preview.total)).toBe(20);
  expect(Number(preview.unsent_quantity)).toBe(0);
  const before=await snapshot(order,key);
  expect(before.events).toHaveLength(1);expect(before.events[0].settled_sale_id).toBeNull();expect(before.sales).toBeNull();expect(before.receipts).toBeNull();
  const bounds=(await db.query(`SELECT o.created_at>=s.started_at AND o.created_at<private.business_day_fixed_cutoff($2,s.business_date) order_in_window,
    private.fiscal_stage_current_fixed_date($3,$2)=s.business_date day_matches
    FROM public.orders o CROSS JOIN public.business_day_state s WHERE o.id=$1 AND s.branch_id=$2`,[order,ids.branchA,org])).rows[0];
  expect(bounds).toEqual({order_in_window:true,day_matches:true});
  await db.query('SAVEPOINT pending_payment');
  try{
   const temp=await pay(order,key,invoice,preview);expect(temp,JSON.stringify(temp)).toMatchObject({success:true,order_completed:true});expect(await stock()).toBe(9);
  }finally{await db.query('ROLLBACK TO SAVEPOINT pending_payment');await db.query('RELEASE SAVEPOINT pending_payment');}
  expect(await snapshot(order,key)).toEqual(before);
  await db.query('SAVEPOINT staged_ineligible');
  try{
   await db.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
   await db.query("CREATE OR REPLACE FUNCTION private.fiscal_sale_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
   expect(await pay(order,key,invoice,preview)).toMatchObject({success:false,error:'FISCAL_SALE_ADMISSION_FAILED',detail:'FISCAL_SALE_SCOPE_UNSUPPORTED'});
   expect(await snapshot(order,key)).toEqual(before);expect(await stock()).toBe(9);
  }finally{await db.query('ROLLBACK TO SAVEPOINT staged_ineligible');await db.query('RELEASE SAVEPOINT staged_ineligible');}
  const paid=await pay(order,key,invoice,preview);expect(paid,JSON.stringify(paid)).toMatchObject({success:true,order_completed:true,sale_id:expect.any(String)});
  const done=await snapshot(order,key);
  expect(done.order_row).toMatchObject({status:'completed',payment_status:'paid'});
  expect(done.events).toHaveLength(1);expect(done.events[0].settled_sale_id).toBe(paid.sale_id);
  expect(done.sales).toHaveLength(1);expect(done.sales[0]).toMatchObject({id:paid.sale_id,source_order_id:order,branch_id:ids.branchA,paid_amount:20,payment_method:'cash',status:'completed'});
  expect(done.receipts).toHaveLength(1);expect(done.old_report).toBe(before.old_report);expect(done.rev).toBe(before.rev);
  expect(await stock()).toBe(9);
  expect((await db.query("SELECT payment_method,amount::float8 amount FROM public.shift_operations WHERE shift_id=$1 AND reference_type='sale' AND reference_id=$2",[ids.shiftA,paid.sale_id])).rows).toEqual([{payment_method:'cash',amount:20}]);
  const journal=(await db.query(`SELECT j.id,j.entry_date::text d,sum(l.debit)::float8 debit,sum(l.credit)::float8 credit,
    sum(CASE WHEN l.account_id=public.resolve_account_key($1,'cash') THEN l.debit ELSE 0 END)::float8 cash
    FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id
    WHERE j.branch_id=$1 AND j.reference_type='sale' AND j.reference_id=$2 GROUP BY j.id`,[ids.branchA,paid.sale_id])).rows;
  expect(journal).toHaveLength(1);expect(journal[0].cash).toBe(20);expect(journal[0].debit).toBe(journal[0].credit);
  const again=await pay(order,key,invoice,preview);expect(again).toMatchObject({success:true,sale_id:paid.sale_id});
  expect(await snapshot(order,key)).toEqual(done);expect(await stock()).toBe(9);
  expect((await db.query('SELECT sale_id FROM private.fiscal_sale_source WHERE sale_id=$1',[paid.sale_id])).rows).toHaveLength(0);
 },30000);
});
