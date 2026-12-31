/**
 * Native synthetic kitchen send scope-first replay. Current canonical API and
 * existing order, permission, inventory and station contracts remain intact.
 * Temporary definitions and all synthetic data roll back; no runtime install.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {attachRawComponentToUnit,rawQtyForUnit} from './componentTestFixtures';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-source-first-kitchen:'+branch;
type Result={success?:boolean;items_sent_count?:number;all_sent?:boolean;order_id?:string;sent?:Array<{send_id:string;quantity:number;current_quantity:number;station_code:string}>};

describe.skipIf(!local)('QA actual kitchen send inventory scope-first revision, never installed',()=>{
 let db:pg.Client,ids:RlsIds,available=false;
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
  await db.query(`
   CREATE TABLE private.qa_kitchen_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_kitchen_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_kitchen_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-source-first-kitchen:'||p_branch::text,0));
     PERFORM 1 FROM private.qa_kitchen_revision WHERE branch_id=p_branch FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_KITCHEN_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   CREATE FUNCTION private.qa_kitchen_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     UPDATE private.qa_kitchen_revision SET revision=revision+1 WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_KITCHEN_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_kitchen_lock(uuid),private.qa_kitchen_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_kitchen_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  const sig='public.send_to_kitchen(uuid,uuid)';
  const def=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[sig])).rows[0].definition;
  const acquire="v_was_served := v_order.kitchen_status = 'served';";
  const success="RETURN v_result || jsonb_build_object('branch_id',v_order.branch_id);";
  expect(def.split(acquire).length,sig+' after original scope, before core lock').toBe(2);
  expect(def.split(success).length,sig+' terminal result').toBe(2);
  expect(def.indexOf(acquire)).toBeLessThan(def.indexOf('v_result := public._send_to_kitchen_core_20260914'));
  expect(def.indexOf(acquire)).toBeGreaterThan(def.indexOf("'BRANCH_MISMATCH'"));
  await db.query(def
   .replace(acquire,"PERFORM private.qa_kitchen_lock(v_order.branch_id);\n  IF NOT EXISTS(SELECT 1 FROM public.orders WHERE id=p_order_id AND branch_id=v_order.branch_id) THEN RAISE EXCEPTION 'QA_KITCHEN_SCOPE_CHANGED'; END IF;\n  "+acquire)
   .replace(success,"IF COALESCE((v_result->>'success')::boolean,false) AND COALESCE((v_result->>'items_sent_count')::integer,0)>0 THEN PERFORM private.qa_kitchen_touch(v_order.branch_id); END IF;\n  "+success));
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 function cart(q:number){
  return JSON.stringify([{product_id:product,unit_name:'piece',quantity:q,unit_price:20,discount_amount:0,bonus_quantity:0,total:q*20}]);
 }
 async function create(q=1){
  const r=await runAsPersist(db,ids.users.cashier,"SELECT public.create_order($1,'takeaway',NULL,NULL,NULL,NULL,$2::jsonb,$3,0,'amount',0,$3,$4) AS r",[ids.branchA,cart(q),q*20,ids.users.cashier]);
  expect(r.error).toBeUndefined();expect(r.rows[0].r).toMatchObject({success:true});return (r.rows[0].r as Result).order_id!;
 }
 async function update(order:string,q:number){
  const r=await runAsPersist(db,ids.users.cashier,"SELECT public.update_order($1,'takeaway',NULL,NULL,NULL,NULL,$2::jsonb,$3,0,'amount',0,$3,'open') AS r",[order,cart(q),q*20]);
  expect(r.error).toBeUndefined();expect(r.rows[0].r).toMatchObject({success:true});
 }
 async function send(order:string){
  return runAsPersist(db,ids.users.cashier,'SELECT public.send_to_kitchen($1,NULL) AS r',[order]);
 }
 async function sendOk(order:string){
  const r=await send(order);expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function revision(branch=ids.branchA){
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_kitchen_revision WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function stock(){return rawQtyForUnit(db,unit,ids.branchA,ids.whA);}
 async function evidence(order:string){
  const sends=(await db.query('SELECT id,order_item_id,sent_quantity::float8 AS quantity FROM public.order_kitchen_sends WHERE order_id=$1 ORDER BY order_item_id',[order])).rows;
  const events=(await db.query('SELECT id,sent_quantity::float8 AS quantity,voided_quantity::float8 AS voided,settled_sale_id FROM public.order_kitchen_inventory_events WHERE order_id=$1 ORDER BY id',[order])).rows;
  return {sends,events};
 }
 async function history(){return (await db.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[ids.branchA])).rows;}
 it('actual new and incremental kitchen sends touch once per positive delta; ordinary replay remains a stock no-op',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock(),closed=await history();
  await db.query('SAVEPOINT qa_kitchen_delta');
  try{
   const order=await create(1);
   const first=await sendOk(order);expect(first,JSON.stringify(first)).toMatchObject({success:true,items_sent_count:1});
   expect(first.sent).toHaveLength(1);expect(first.sent![0].station_code).toBe('qa-kit');
   expect(await stock()).toBe(base-1);expect(await revision()).toBe(1);
   const before=await evidence(order);expect(before.sends).toHaveLength(1);expect(before.events).toHaveLength(1);
   expect(before.sends[0].quantity).toBe(1);expect(before.events[0]).toMatchObject({quantity:1,voided:0,settled_sale_id:null});
   expect(await sendOk(order)).toMatchObject({success:true,items_sent_count:0});expect(await evidence(order)).toEqual(before);expect(await revision()).toBe(1);
   // Actual order edit, not a direct sent-row manipulation. This exercise
   // covers the resulting kitchen delta, not a guard on the edit itself.
   await update(order,2);
   expect(await revision()).toBe(1);expect(await stock()).toBe(base-1);
   const second=await sendOk(order);expect(second,JSON.stringify(second)).toMatchObject({success:true,items_sent_count:1});
   expect(Number(second.sent![0].quantity)).toBe(1);expect(Number(second.sent![0].current_quantity)).toBe(2);
   expect(second.sent![0].send_id).toBe(first.sent![0].send_id);
   const after=await evidence(order);expect(after.sends).toHaveLength(1);expect(after.sends[0].quantity).toBe(2);
   expect(after.events.reduce((n,x)=>n+Number(x.quantity),0)).toBe(2);
   expect(await stock()).toBe(base-2);expect(await revision()).toBe(2);
   expect(await sendOk(order)).toMatchObject({success:true,items_sent_count:0});expect(await evidence(order)).toEqual(after);
   expect(await revision()).toBe(2);expect(await revision(ids.branchB)).toBe(0);expect(await history()).toEqual(closed);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_kitchen_delta');await db.query('RELEASE SAVEPOINT qa_kitchen_delta');}
  expect(await stock()).toBe(base);expect(await revision()).toBe(0);
 });
 it('injected revision persistence failure rolls back actual send, raw issuance, events, and order display state',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock(),closed=await history();
  await db.query('SAVEPOINT qa_kitchen_fault');
  try{
   const order=await create();
   const before=(await db.query('SELECT status,kitchen_status,kitchen_sent_at FROM public.orders WHERE id=$1',[order])).rows;
   await db.query(`CREATE FUNCTION private.qa_kitchen_revision_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
   BEGIN RAISE EXCEPTION 'QA_KITCHEN_REVISION_WRITE_FAILED'; END;$q$;
   CREATE TRIGGER qa_kitchen_revision_failure BEFORE UPDATE ON private.qa_kitchen_revision FOR EACH ROW EXECUTE FUNCTION private.qa_kitchen_revision_failure();`);
   await db.query('SAVEPOINT qa_kitchen_request');
   const result=await send(order);
   await db.query('ROLLBACK TO SAVEPOINT qa_kitchen_request');await db.query('RELEASE SAVEPOINT qa_kitchen_request');
   expect(result.error).toContain('QA_KITCHEN_REVISION_WRITE_FAILED');
   expect(await evidence(order)).toEqual({sends:[],events:[]});
   expect(await stock()).toBe(base);expect(await revision()).toBe(0);expect(await history()).toEqual(closed);
   expect((await db.query('SELECT status,kitchen_status,kitchen_sent_at FROM public.orders WHERE id=$1',[order])).rows).toEqual(before);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_kitchen_fault');await db.query('RELEASE SAVEPOINT qa_kitchen_fault');}
 });
 it('actual kitchen writer waits on existing prospective scope before inventory issue; unrelated branch independent; rollback restores all',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock();
  await db.query('SAVEPOINT qa_kitchen_wait_setup');
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  let writing:Promise<Result>|null=null,waiting:Promise<{ok:boolean;error?:unknown}>|null=null,started=false,released=false;
  try{
   const order=await create();
   const dbPid=(await db.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const waiterPid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){
    for(let i=0;i<40;i++){
     const s=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
     if(s.rows[0].waiting)return true;
     await new Promise(resolve=>setTimeout(resolve,25));
    }return false;
   }
   await db.query('SAVEPOINT qa_kitchen_wait');started=true;await db.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   writing=sendOk(order);void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');expect(await writing).toMatchObject({success:true,items_sent_count:1});
   expect(await stock()).toBe(base-1);expect(await revision()).toBe(1);
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(error=>({ok:false,error}));
   expect(await waitForLock(waiterPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_kitchen_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});expect(await stock()).toBe(base);expect(await revision()).toBe(0);
   expect(await evidence(order)).toEqual({sends:[],events:[]});
  }finally{
   if(writing&&!waiting){await waiter.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(started&&!released)await db.query('ROLLBACK TO SAVEPOINT qa_kitchen_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});await waiter.end();await observer.end();
   await db.query('ROLLBACK TO SAVEPOINT qa_kitchen_wait_setup');await db.query('RELEASE SAVEPOINT qa_kitchen_wait_setup');
  }
  expect(await stock()).toBe(base);expect(await revision()).toBe(0);
 },30000);
});
