/** Native rollback-only actual first complete kitchen send from new source. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {attachRawComponentToUnit,rawQtyForUnit} from './componentTestFixtures';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('actual disabled first complete kitchen send',()=>{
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
  const r=await runAsPersist(db,ids.users.cashier,query,params);expect(r.error).toBeUndefined();return r.rows[0].r as {success:boolean;order_id:string;order_number:string;shift_id:string;items_sent_count:number;all_sent:boolean};
 }
 async function create(kind='takeaway',target:string|null=null,q=1){
  const cart=JSON.stringify([{product_id:product,unit_name:'piece',quantity:q,unit_price:20,discount_amount:0,bonus_quantity:0,total:q*20}]);
  return invoke("SELECT public.create_order($1,$2,$3,NULL,NULL,NULL,$4::jsonb,$5,0,'amount',0,$5,$6) AS r",[ids.branchA,kind,target,cart,q*20,ids.users.cashier]);
 }
 async function send(order:string){return invoke('SELECT public.send_to_kitchen($1,NULL) AS r',[order]);}
 async function snapshot(order:string){
  return (await db.query(`SELECT
   (SELECT to_jsonb(o) FROM public.orders o WHERE id=$1) order_row,
   (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM public.order_kitchen_sends s WHERE order_id=$1) sends,
   (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM public.order_kitchen_inventory_events e WHERE order_id=$1) events,
   (SELECT jsonb_agg(to_jsonb(f) ORDER BY f.id) FROM public.order_kitchen_inventory_effects f JOIN public.order_kitchen_inventory_events e ON e.id=f.event_id WHERE e.order_id=$1) effects,
   (SELECT to_jsonb(s) FROM private.fiscal_order_send_source s WHERE order_id=$1) source,
   (SELECT md5(jsonb_agg(to_jsonb(c) ORDER BY id)::text) FROM public.daily_closes c WHERE branch_id=$2) old_report,
   (SELECT evidence_revision::int FROM private.fiscal_period_registry WHERE branch_id=$2) revision`,[order,ids.branchA])).rows[0];
 }
 async function denied(order:string,detail:string){
  await db.query('SAVEPOINT deny_native');
  try{
   const r=await runAsPersist(db,ids.users.cashier,'SELECT public.send_to_kitchen($1,NULL) AS r',[order]);
   expect(r.error??JSON.stringify(r.rows),detail).toContain(detail);
  }finally{await db.query('ROLLBACK TO SAVEPOINT deny_native');await db.query('RELEASE SAVEPOINT deny_native');}
 }
 it('first full send exact original stock event, actual replay no-op, old source refused and rollback',async ctx=>{
  if(!available)return ctx.skip();
  const old=await create();expect(old).toMatchObject({success:true});
  expect((await db.query<{ready:boolean}>('SELECT private.fiscal_order_send_ready($1) ready',[org])).rows[0].ready).toBe(false);
  const oldBefore=await snapshot(old.order_id);
  await db.query('SAVEPOINT inactive_path');
  try{expect(await send(old.order_id)).toMatchObject({success:true,items_sent_count:1,all_sent:true});expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(9);}
  finally{await db.query('ROLLBACK TO SAVEPOINT inactive_path');await db.query('RELEASE SAVEPOINT inactive_path');}
  expect(await snapshot(old.order_id)).toEqual(oldBefore);
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_order_send_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await denied(old.order_id,'FISCAL_ORDER_SEND_SOURCE_UNKNOWN');
  expect(await snapshot(old.order_id)).toEqual(oldBefore);
  await db.query("UPDATE public.shifts SET status='closed',closed_at=now()-interval '1 hour',opened_at=now()-interval '2 hours' WHERE id=$1",[ids.shiftA]);
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_shift_open_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_order_create_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  const opened=await invoke("SELECT public.open_shift($1,0,'QA new shift') r",[ids.branchA]);expect(opened,JSON.stringify(opened)).toMatchObject({success:true,already_open:false,opening_amount:0});
  const order=await create();expect(order,JSON.stringify(order)).toMatchObject({success:true});
  const before=await snapshot(order.order_id);expect(before.revision).toBe(2);expect(before.source).toBeNull();
  expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(10);
  await db.query('SAVEPOINT sealed_date');
  try{await db.query('UPDATE private.fiscal_period_registry SET sealed_through=CURRENT_DATE WHERE branch_id=$1',[ids.branchA]);await denied(order.order_id,'FISCAL_PERIOD_SEALED');}
  finally{await db.query('ROLLBACK TO SAVEPOINT sealed_date');await db.query('RELEASE SAVEPOINT sealed_date');}
  await db.query('SAVEPOINT unknown_date');
  try{await db.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[ids.branchA]);await denied(order.order_id,'FISCAL_EFFECTIVE_DATE_UNKNOWN');}
  finally{await db.query('ROLLBACK TO SAVEPOINT unknown_date');await db.query('RELEASE SAVEPOINT unknown_date');}
  expect(await snapshot(order.order_id)).toEqual(before);
  await db.query('SAVEPOINT terminal_fault');
  try{
   await db.query(`CREATE FUNCTION private.qa_send_source_fault() RETURNS trigger LANGUAGE plpgsql AS $q$
      BEGIN RAISE EXCEPTION 'QA_SEND_SOURCE_TOUCH_FAILED';END;$q$;
      CREATE TRIGGER qa_send_source_fault BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_send_source_fault();`);
   await denied(order.order_id,'QA_SEND_SOURCE_TOUCH_FAILED');
   expect(await snapshot(order.order_id)).toEqual(before);expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(10);
  }finally{await db.query('ROLLBACK TO SAVEPOINT terminal_fault');await db.query('RELEASE SAVEPOINT terminal_fault');}
  await db.query('SAVEPOINT pending_send');
  try{expect(await send(order.order_id)).toMatchObject({success:true,items_sent_count:1,all_sent:true});expect((await snapshot(order.order_id)).revision).toBe(3);}
  finally{await db.query('ROLLBACK TO SAVEPOINT pending_send');await db.query('RELEASE SAVEPOINT pending_send');}
  expect(await snapshot(order.order_id)).toEqual(before);expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(10);
  const sent=await send(order.order_id);expect(sent).toMatchObject({success:true,items_sent_count:1,all_sent:true});
  const after=await snapshot(order.order_id);
  expect(after.revision).toBe(3);expect(after.sends).toHaveLength(1);expect(after.events).toHaveLength(1);
  expect(after.events[0]).toMatchObject({order_id:order.order_id,branch_id:ids.branchA,kitchen_send_id:after.sends[0].id,sent_quantity:1,voided_quantity:0,settled_sale_id:null});
  expect(after.effects.length).toBeGreaterThan(0);
  expect(after.source).toMatchObject({order_id:order.order_id,branch_id:ids.branchA,shift_id:opened.shift_id,actor_id:ids.users.cashier,warehouse_id:ids.whA,line_count:1});
  expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(9);
  expect(await send(order.order_id)).toMatchObject({success:true,items_sent_count:0,all_sent:true});
  expect(await snapshot(order.order_id)).toEqual(after);expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(9);
  expect(after.old_report).toBe(before.old_report);expect((await snapshot(old.order_id)).events).toEqual(oldBefore.events);
 },30000);
});
