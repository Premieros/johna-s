/** Native rollback-only actual immutable new saved order creation. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {attachRawComponentToUnit,rawQtyForUnit} from './componentTestFixtures';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('actual disabled new order creation witness',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',table='';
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
  table=randomUUID();
  await db.query("INSERT INTO public.dining_tables(id,name,branch_id,capacity,status) VALUES($1,'QA new fiscal table',$2,4,'vacant')",[table,ids.branchA]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function invoke(query:string,params:unknown[]){
  const r=await runAsPersist(db,ids.users.cashier,query,params);expect(r.error).toBeUndefined();return r.rows[0].r as {success:boolean;order_id:string;order_number:string;shift_id:string};
 }
 async function create(kind='takeaway',target:string|null=null,q=1){
  const cart=JSON.stringify([{product_id:product,unit_name:'piece',quantity:q,unit_price:20,discount_amount:0,bonus_quantity:0,total:q*20}]);
  return invoke("SELECT public.create_order($1,$2,$3,NULL,NULL,NULL,$4::jsonb,$5,0,'amount',0,$5,$6) AS r",[ids.branchA,kind,target,cart,q*20,ids.users.cashier]);
 }
 async function state(){
  return (await db.query(`SELECT
   (SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM public.orders o WHERE branch_id=$1) orders,
   (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM public.order_items i JOIN public.orders o ON o.id=i.order_id WHERE o.branch_id=$1) items,
   (SELECT jsonb_agg(to_jsonb(s) ORDER BY order_id) FROM private.fiscal_order_create_source s WHERE branch_id=$1) sources,
   (SELECT to_jsonb(t) FROM public.dining_tables t WHERE id=$2) table_row,
   (SELECT md5(jsonb_agg(to_jsonb(c) ORDER BY id)::text) FROM public.daily_closes c WHERE branch_id=$1) old_report,
   (SELECT md5(jsonb_agg(to_jsonb(o) ORDER BY id)::text) FROM public.orders o WHERE branch_id=$3) other,
   (SELECT evidence_revision::int FROM private.fiscal_period_registry WHERE branch_id=$1) revision`,[ids.branchA,table,ids.branchB])).rows[0];
 }
 it('original current-day order creation, native table busy guard, exact source and rollback; no historical backfill',async ctx=>{
  if(!available)return ctx.skip();
  const pre=await state();
  expect((await db.query<{ready:boolean}>('SELECT private.fiscal_order_create_ready($1) ready',[org])).rows[0].ready).toBe(false);
  await db.query('SAVEPOINT inactive_path');
  try{expect(await create()).toMatchObject({success:true});expect((await state()).sources).toBeNull();}
  finally{await db.query('ROLLBACK TO SAVEPOINT inactive_path');await db.query('RELEASE SAVEPOINT inactive_path');}
  expect(await state()).toEqual(pre);
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_order_create_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  expect(await create()).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_ORDER_SHIFT_UNKNOWN'});
  expect(await state()).toEqual(pre);
  // Pre-existing synthetic shift is not provenance. Prepare prior closed shift
  // fixture, then exercise the real opening leaf to get a new immutable source.
  await db.query("UPDATE public.shifts SET status='closed',closed_at=now()-interval '1 hour',opened_at=now()-interval '2 hours' WHERE id=$1",[ids.shiftA]);
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_shift_open_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  const opened=await invoke("SELECT public.open_shift($1,0,'QA new shift') r",[ids.branchA]);expect(opened,JSON.stringify(opened)).toMatchObject({success:true,already_open:false,opening_amount:0});
  const shift=opened.shift_id as string;
  const day=(await db.query<{d:string}>('SELECT CURRENT_DATE::text d')).rows[0].d;
  expect((await db.query('SELECT shift_id,effective_date::text d FROM private.fiscal_shift_open_source WHERE shift_id=$1',[shift])).rows).toEqual([{shift_id:shift,d:day}]);
  const before=await state();expect(before.revision).toBe(1);
  await db.query('SAVEPOINT sealed_date');
  try{
   await db.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[ids.branchA,day]);
   expect(await create()).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_PERIOD_SEALED'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT sealed_date');await db.query('RELEASE SAVEPOINT sealed_date');}
  await db.query('SAVEPOINT unknown_date');
  try{
   await db.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[ids.branchA]);
   expect(await create()).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_EFFECTIVE_DATE_UNKNOWN'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT unknown_date');await db.query('RELEASE SAVEPOINT unknown_date');}
  expect(await state()).toEqual(before);
  await db.query('SAVEPOINT terminal_fault');
  try{
   await db.query(`CREATE FUNCTION private.qa_order_source_fault() RETURNS trigger LANGUAGE plpgsql AS $q$
      BEGIN RAISE EXCEPTION 'QA_ORDER_SOURCE_TOUCH_FAILED';END;$q$;
      CREATE TRIGGER qa_order_source_fault BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_order_source_fault();`);
   expect(await create('dine_in',table)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_ORDER_SOURCE_TOUCH_FAILED'});
   expect(await state()).toEqual(before);
  }finally{await db.query('ROLLBACK TO SAVEPOINT terminal_fault');await db.query('RELEASE SAVEPOINT terminal_fault');}
  await db.query('SAVEPOINT pending_order');
  try{expect(await create('dine_in',table)).toMatchObject({success:true});expect((await state()).revision).toBe(2);}
  finally{await db.query('ROLLBACK TO SAVEPOINT pending_order');await db.query('RELEASE SAVEPOINT pending_order');}
  expect(await state()).toEqual(before);
  const made=await create('dine_in',table);expect(made,JSON.stringify(made)).toMatchObject({success:true,order_id:expect.any(String)});
  const after=await state();expect(after.revision).toBe(2);expect(after.table_row.status).toBe('occupied');
  expect(after.sources).toHaveLength(1);
  expect(after.sources[0]).toMatchObject({order_id:made.order_id,branch_id:ids.branchA,shift_id:shift,effective_date:day,created_by:ids.users.cashier,order_number:made.order_number,order_type:'dine_in'});
  const exact=(await db.query(`SELECT s.created_at=o.created_at matched, s.initial_items_digest=(SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY id)::text) FROM public.order_items i WHERE order_id=o.id) lines_match
    FROM private.fiscal_order_create_source s JOIN public.orders o ON o.id=s.order_id WHERE s.order_id=$1`,[made.order_id])).rows[0];
  expect(exact).toEqual({matched:true,lines_match:true});
  expect(await create('dine_in',table)).toMatchObject({success:false,error:'TABLE_BUSY'});
  expect(await state()).toEqual(after);
  expect(after.old_report).toBe(before.old_report);expect(after.other).toBe(before.other);expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(10);
  // Takeaway lacks a client operation key: two deliberate calls are two
  // distinct new orders. Do not falsely claim durable retry suppression.
  const one=await create(),two=await create();
  expect(one).toMatchObject({success:true});expect(two).toMatchObject({success:true});
  expect(one.order_id).not.toBe(two.order_id);expect((await state()).revision).toBe(4);
 },30000);
});
