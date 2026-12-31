/** Native rollback-only linked checkout from witnessed order and send. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {attachRawComponentToUnit,rawQtyForUnit} from './componentTestFixtures';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('actual disabled edited linked checkout',()=>{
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
  const r=await runAsPersist(db,ids.users.cashier,query,params);expect(r.error).toBeUndefined();return r.rows[0].r as {success:boolean;order_id:string;order_number:string;shift_id:string;items_sent_count:number;all_sent:boolean;sale_id:string;idempotent_replay:boolean;items:unknown[];subtotal:number;discount_amount:number;tax_amount:number;total:number};
 }
 async function create(kind='takeaway',target:string|null=null,q=1){
  const cart=JSON.stringify([{product_id:product,unit_name:'piece',quantity:q,unit_price:20,discount_amount:0,bonus_quantity:0,total:q*20}]);
  return invoke("SELECT public.create_order($1,$2,$3,NULL,NULL,NULL,$4::jsonb,$5,0,'amount',0,$5,$6) AS r",[ids.branchA,kind,target,cart,q*20,ids.users.cashier]);
 }
 async function send(order:string){return invoke('SELECT public.send_to_kitchen($1,NULL) AS r',[order]);}
 async function pay(order:string,key:string,invoice:string,shift:string,preview:{items:unknown[];subtotal:number;discount_amount:number;tax_amount:number;total:number}){
  return invoke(`SELECT public.process_sale_idempotent(
    p_client_operation_key := $1,p_invoice_number := $2,p_branch_id := $3,p_warehouse_id := $4,
    p_customer_id := NULL,p_salesperson_id := NULL,p_subtotal := $5,p_discount_amount := $6,
    p_discount_type := 'amount',p_tax_amount := $7,p_bonus_amount := 0,p_total := $8,
    p_paid_amount := $8,p_payment_method := 'cash',p_status := 'completed',p_items := $9::jsonb,p_shift_id := $10,
    p_order_type := 'takeaway',p_table_id := NULL,p_order_id := $11,p_guest_count := NULL
  ) AS r`,[key,invoice,ids.branchA,ids.whA,Number(preview.subtotal),Number(preview.discount_amount),Number(preview.tax_amount),Number(preview.total),JSON.stringify(preview.items),shift,order]);
 }
 async function snap(order:string,key:string){
  return (await db.query(`SELECT
   (SELECT to_jsonb(o) FROM public.orders o WHERE id=$1) order_row,
   (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM public.order_kitchen_inventory_events e WHERE order_id=$1) events,
   (SELECT jsonb_agg(to_jsonb(f) ORDER BY f.id) FROM public.order_kitchen_inventory_effects f JOIN public.order_kitchen_inventory_events e ON e.id=f.event_id WHERE e.order_id=$1) effects,
   (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM public.sales s WHERE source_order_id=$1) sales,
   (SELECT jsonb_agg(to_jsonb(r)) FROM private.pos_sale_idempotency r WHERE branch_id=$2 AND operation_key=$3) receipts,
   (SELECT to_jsonb(s) FROM private.fiscal_linked_sale_source s WHERE order_id=$1) source,
   (SELECT md5(jsonb_agg(to_jsonb(c) ORDER BY id)::text) FROM public.daily_closes c WHERE branch_id=$2) old_report,
   (SELECT evidence_revision::int FROM private.fiscal_period_registry WHERE branch_id=$2) revision`,[order,ids.branchA,key])).rows[0];
 }
 it('actual witnessed edited same-day linked payment, latest revision, no second stock consumption, receipt replay and rollback',async ctx=>{
  if(!available)return ctx.skip();
  const old=await create();expect(old).toMatchObject({success:true});
  expect(await send(old.order_id)).toMatchObject({success:true,items_sent_count:1});
  const oldPreview=await invoke('SELECT public.get_order_settlement_preview($1) r',[old.order_id]);
  expect(oldPreview.success).toBe(true);expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(9);
  const oldKey=randomUUID(),oldInvoice='QA-OLD-'+randomUUID(),oldBefore=await snap(old.order_id,oldKey);
  expect((await db.query<{ready:boolean}>('SELECT private.fiscal_linked_sale_ready($1) ready',[org])).rows[0].ready).toBe(false);
  await db.query('SAVEPOINT inactive_path');
  try{expect(await pay(old.order_id,oldKey,oldInvoice,ids.shiftA,oldPreview)).toMatchObject({success:true});}
  finally{await db.query('ROLLBACK TO SAVEPOINT inactive_path');await db.query('RELEASE SAVEPOINT inactive_path');}
  expect(await snap(old.order_id,oldKey)).toEqual(oldBefore);
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_linked_sale_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  expect(await pay(old.order_id,oldKey,oldInvoice,ids.shiftA,oldPreview)).toMatchObject({success:false,error:'FISCAL_SALE_ADMISSION_FAILED',detail:'FISCAL_LINKED_SOURCE_UNKNOWN'});
  expect(await snap(old.order_id,oldKey)).toEqual(oldBefore);
  await db.query("UPDATE public.shifts SET status='closed',closed_at=now()-interval '1 hour',opened_at=now()-interval '2 hours' WHERE id=$1",[ids.shiftA]);
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_shift_open_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_order_create_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_order_send_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_order_edit_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  const opened=await invoke("SELECT public.open_shift($1,0,'QA new shift') r",[ids.branchA]);expect(opened,JSON.stringify(opened)).toMatchObject({success:true,opening_amount:0});
  const order=await create();expect(order).toMatchObject({success:true});
  const initial=(await db.query<{id:string}>('SELECT id FROM public.order_items WHERE order_id=$1',[order.order_id])).rows[0].id;
  const revised=JSON.stringify([{order_item_id:initial,product_id:product,unit_name:'piece',quantity:2,unit_price:20,discount_amount:0,bonus_quantity:0,total:40}]);
  expect(await invoke("SELECT public.update_order($1,'takeaway',NULL,NULL,NULL,NULL,$2::jsonb,40,0,'amount',0,40,'open') r",[order.order_id,revised])).toMatchObject({success:true});
  expect((await db.query('SELECT id,quantity::float8 quantity FROM public.order_items WHERE order_id=$1',[order.order_id])).rows).toEqual([{id:initial,quantity:2}]);
  expect((await db.query('SELECT edit_seq::int seq FROM private.fiscal_order_edit_source WHERE order_id=$1',[order.order_id])).rows).toEqual([{seq:1}]);
  expect(await send(order.order_id)).toMatchObject({success:true,items_sent_count:1});
  const key=randomUUID(),invoice='QA-LINKED-'+randomUUID(),preview=await invoke('SELECT public.get_order_settlement_preview($1) r',[order.order_id]);
  expect(preview.success).toBe(true);expect(Number(preview.total)).toBe(40);
  expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(7);
  const before=await snap(order.order_id,key);expect(before.revision).toBe(4);
  await db.query('SAVEPOINT sealed_date');
  try{await db.query('UPDATE private.fiscal_period_registry SET sealed_through=CURRENT_DATE WHERE branch_id=$1',[ids.branchA]);expect(await pay(order.order_id,key,invoice,opened.shift_id,preview)).toMatchObject({success:false,error:'FISCAL_SALE_ADMISSION_FAILED',detail:'FISCAL_PERIOD_SEALED'});}
  finally{await db.query('ROLLBACK TO SAVEPOINT sealed_date');await db.query('RELEASE SAVEPOINT sealed_date');}
  expect(await snap(order.order_id,key)).toEqual(before);
  await db.query('SAVEPOINT terminal_fault');
  try{
   await db.query(`CREATE FUNCTION private.qa_linked_sale_fault() RETURNS trigger LANGUAGE plpgsql AS $q$
      BEGIN RAISE EXCEPTION 'QA_LINKED_SALE_TOUCH_FAILED';END;$q$;
      CREATE TRIGGER qa_linked_sale_fault BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_linked_sale_fault();`);
   await expect(pay(order.order_id,key,invoice,opened.shift_id,preview)).rejects.toThrow('QA_LINKED_SALE_TOUCH_FAILED');
  }finally{await db.query('ROLLBACK TO SAVEPOINT terminal_fault');await db.query('RELEASE SAVEPOINT terminal_fault');}
  expect(await snap(order.order_id,key)).toEqual(before);expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(7);
  await db.query('SAVEPOINT pending_payment');
  try{expect(await pay(order.order_id,key,invoice,opened.shift_id,preview)).toMatchObject({success:true});expect((await snap(order.order_id,key)).revision).toBe(5);}
  finally{await db.query('ROLLBACK TO SAVEPOINT pending_payment');await db.query('RELEASE SAVEPOINT pending_payment');}
  expect(await snap(order.order_id,key)).toEqual(before);
  const paid=await pay(order.order_id,key,invoice,opened.shift_id,preview);expect(paid,JSON.stringify(paid)).toMatchObject({success:true,idempotent_replay:false,sale_id:expect.any(String)});
  const after=await snap(order.order_id,key);expect(after.revision).toBe(5);expect(after.order_row).toMatchObject({status:'completed',payment_status:'paid'});
  expect(after.sales).toHaveLength(1);expect(after.events).toHaveLength(1);expect(after.events[0].settled_sale_id).toBe(paid.sale_id);
  expect(after.effects).toEqual(before.effects);expect(after.receipts).toHaveLength(1);
  expect(after.source).toMatchObject({sale_id:paid.sale_id,order_id:order.order_id,branch_id:ids.branchA,shift_id:opened.shift_id,operation_key:key,amount:40,order_edit_seq:1});
  expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(7);
  expect(await pay(order.order_id,key,invoice,opened.shift_id,preview)).toMatchObject({success:true,idempotent_replay:true,sale_id:paid.sale_id});
  expect(await snap(order.order_id,key)).toEqual(after);expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(7);
  expect(after.old_report).toBe(before.old_report);expect((await snap(old.order_id,oldKey)).sales).toBeNull();
  expect((await db.query('SELECT xid FROM private.fiscal_linked_sale_context')).rows).toHaveLength(0);
 },30000);
});
