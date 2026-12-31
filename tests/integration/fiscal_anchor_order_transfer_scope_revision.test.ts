/**
 * Native synthetic full order-table transfer scope-first replay. Current canonical API and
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
const scope=(branch:string)=>'qa-source-first-order-transfer:'+branch;
type Result={success?:boolean;items_sent_count?:number;all_sent?:boolean;order_id?:string;sent?:Array<{send_id:string;quantity:number;current_quantity:number;station_code:string}>};

describe.skipIf(!local)('QA actual full order table transfer scope-first revision, never installed',()=>{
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
   CREATE TABLE private.qa_order_transfer_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_order_transfer_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_order_transfer_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-source-first-order-transfer:'||p_branch::text,0));
     PERFORM 1 FROM private.qa_order_transfer_revision WHERE branch_id=p_branch FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_ORDER_TRANSFER_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   CREATE FUNCTION private.qa_order_transfer_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     UPDATE private.qa_order_transfer_revision SET revision=revision+1 WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_ORDER_TRANSFER_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_order_transfer_lock(uuid),private.qa_order_transfer_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_order_transfer_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  // Same explicit transfer-only synthetic cashier capability used by the
  // existing native multi-item transfer fixture; no broad users.manage.
  await db.query(`UPDATE public.roles SET permissions=(CASE WHEN COALESCE(permissions,'[]'::jsonb) ? 'pos.order.transfer'
    THEN permissions ELSE COALESCE(permissions,'[]'::jsonb)||'["pos.order.transfer"]'::jsonb END)-'users.manage' WHERE role='cashier'`);
  const permission=await runAsPersist(db,ids.users.cashier,"SELECT public.can_permission('pos.order.transfer') AS transfer,public.can_permission('users.manage') AS users_manage");
  expect(permission.error).toBeUndefined();expect(permission.rows[0]).toEqual({transfer:true,users_manage:false});
  await db.query(`
   CREATE FUNCTION private.qa_order_transfer_source(p_order uuid) RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   DECLARE b uuid;owner_id uuid;
   BEGIN
      SELECT branch_id,cashier_id INTO b,owner_id FROM public.orders WHERE id=p_order;
      IF b IS NOT NULL AND auth.uid() IS NOT NULL AND public.can_permission('pos.order.transfer')
        AND public.user_may_access_branch(b) AND (owner_id=auth.uid() OR public.can_manage_other_pos_orders()) THEN
       PERFORM private.qa_order_transfer_lock(b);RETURN b;
      END IF;
      RETURN NULL;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_order_transfer_source(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  const sig='public.transfer_order_to_table(uuid,uuid)';
  const def=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[sig])).rows[0].definition;
  const decl='DECLARE\n  v_uid uuid := auth.uid();';
  const acquire='SELECT * INTO v_order\n  FROM public.orders\n  WHERE id = p_order_id\n  FOR UPDATE;';
  const recheck='IF p_target_table_id = v_order.table_id THEN';
  const success="RETURN jsonb_build_object(\n    'success', true,\n    'order_id', p_order_id,";
  for(const marker of [decl,acquire,recheck,success])expect(def.split(marker).length,marker).toBe(2);
  expect(def.indexOf(acquire)).toBeGreaterThan(def.indexOf("'pos.order.transfer'"));expect(def.indexOf(recheck)).toBeLessThan(def.indexOf('SELECT * INTO v_source'));
  await db.query(def.replace(decl,decl+'\n  v_qa_scope uuid;')
    .replace(acquire,'v_qa_scope:=private.qa_order_transfer_source(p_order_id);\n  '+acquire)
    .replace(recheck,"IF v_qa_scope IS DISTINCT FROM v_order.branch_id THEN RAISE EXCEPTION 'QA_ORDER_TRANSFER_SCOPE_CHANGED'; END IF;\n  "+recheck)
    .replace(success,'PERFORM private.qa_order_transfer_touch(v_order.branch_id);\n  '+success));
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 function cart(q:number){
  return JSON.stringify([{product_id:product,unit_name:'piece',quantity:q,unit_price:20,discount_amount:0,bonus_quantity:0,total:q*20}]);
 }
 async function table(){
  return (await db.query<{id:string}>("INSERT INTO public.dining_tables(branch_id,name,status,capacity,is_active) VALUES($1,$2,'vacant',4,true) RETURNING id",[ids.branchA,'QA transfer table '+randomUUID()])).rows[0].id;
 }
 async function create(tableId:string,q=1){
  const r=await runAsPersist(db,ids.users.cashier,"SELECT public.create_order($1,'dine_in',$2,NULL,2,NULL,$3::jsonb,$4,0,'amount',0,$4,$5) AS r",[ids.branchA,tableId,cart(q),q*20,ids.users.cashier]);
  expect(r.error).toBeUndefined();expect(r.rows[0].r).toMatchObject({success:true});return (r.rows[0].r as Result).order_id!;
 }
 async function send(order:string){
  return runAsPersist(db,ids.users.cashier,'SELECT public.send_to_kitchen($1,NULL) AS r',[order]);
 }
 async function sendOk(order:string){
  const r=await send(order);expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function revision(branch=ids.branchA){
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_order_transfer_revision WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function stock(){return rawQtyForUnit(db,unit,ids.branchA,ids.whA);}
 async function evidence(order:string){
  const sends=(await db.query('SELECT id,order_item_id,sent_quantity::float8 AS quantity FROM public.order_kitchen_sends WHERE order_id=$1 ORDER BY order_item_id',[order])).rows;
  const events=(await db.query('SELECT id,sent_quantity::float8 AS quantity,voided_quantity::float8 AS voided,settled_sale_id FROM public.order_kitchen_inventory_events WHERE order_id=$1 ORDER BY id',[order])).rows;
  return {sends,events};
 }
 async function history(){return (await db.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[ids.branchA])).rows;}
 async function transfer(order:string,target:string){
  return runAsPersist(db,ids.users.cashier,'SELECT public.transfer_order_to_table($1,$2) AS r',[order,target]);
 }
 async function move(order:string,target:string){
  const r=await transfer(order,target);expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function placement(order:string,source:string,target:string){
  const orderRow=(await db.query('SELECT branch_id,cashier_id,table_id,status,payment_status,total::float8 AS total FROM public.orders WHERE id=$1',[order])).rows;
  const tableRows=(await db.query('SELECT id,status FROM public.dining_tables WHERE id=ANY($1::uuid[]) ORDER BY id',[[source,target]])).rows;
  const audit=(await db.query<{n:number}>("SELECT count(*)::int AS n FROM public.audit_log WHERE entity_id=$1 AND action='ORDER_TABLE_TRANSFERRED'",[order])).rows[0].n;
  return {orderRow,tableRows,audit};
 }
 it('actual sent order relocates to vacant table once without changing raw/cash/sends; occupied and same-table refusals preserve transfer state',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock(),closed=await history();
  await db.query('SAVEPOINT qa_table_transfer');
  try{
   const source=await table(),target=await table(),occupied=await table();
   const order=await create(source);await create(occupied);
   expect(await sendOk(order)).toMatchObject({success:true,items_sent_count:1});
   const original=await placement(order,source,target),sent=await evidence(order);
   expect(await stock()).toBe(base-1);expect(await revision()).toBe(0);
   expect(await move(order,occupied)).toMatchObject({success:false,error:'TARGET_TABLE_OCCUPIED'});
   expect(await move(order,source)).toMatchObject({success:false,error:'SAME_TABLE'});
   expect(await placement(order,source,target)).toEqual(original);expect(await evidence(order)).toEqual(sent);expect(await revision()).toBe(0);
   const moved=await move(order,target);expect(moved,JSON.stringify(moved)).toMatchObject({success:true,order_id:order,source_table_id:source,target_table_id:target,source_table_status:'vacant',target_table_status:'occupied'});
   const current=await placement(order,source,target);
   expect(current.orderRow).toEqual([{...original.orderRow[0],table_id:target}]);
   expect(current.tableRows.find(x=>x.id===source)?.status).toBe('vacant');expect(current.tableRows.find(x=>x.id===target)?.status).toBe('occupied');expect(current.audit).toBe(original.audit+1);
   expect(await evidence(order)).toEqual(sent);expect(await stock()).toBe(base-1);expect(await revision()).toBe(1);
   expect(await move(order,target)).toMatchObject({success:false,error:'SAME_TABLE'});
   expect(await placement(order,source,target)).toEqual(current);expect(await evidence(order)).toEqual(sent);
   expect(await revision()).toBe(1);expect(await revision(ids.branchB)).toBe(0);expect(await history()).toEqual(closed);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_table_transfer');await db.query('RELEASE SAVEPOINT qa_table_transfer');}
  expect(await stock()).toBe(base);expect(await revision()).toBe(0);
 });
 it('injected final revision fault rolls back actual relocation, table occupancy and transfer audit',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_transfer_fault');
  try{
   const source=await table(),target=await table(),order=await create(source);
   const base=await stock(),original=await placement(order,source,target),sent=await evidence(order);
   await db.query(`CREATE FUNCTION private.qa_transfer_revision_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_TRANSFER_REVISION_WRITE_FAILED'; END;$q$;
    CREATE TRIGGER qa_transfer_revision_failure BEFORE UPDATE ON private.qa_order_transfer_revision FOR EACH ROW EXECUTE FUNCTION private.qa_transfer_revision_failure();`);
   await db.query('SAVEPOINT qa_transfer_request');
   const result=await transfer(order,target);
   await db.query('ROLLBACK TO SAVEPOINT qa_transfer_request');await db.query('RELEASE SAVEPOINT qa_transfer_request');
   expect(result.error).toContain('QA_TRANSFER_REVISION_WRITE_FAILED');
   expect(await placement(order,source,target)).toEqual(original);expect(await evidence(order)).toEqual(sent);expect(await stock()).toBe(base);expect(await revision()).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_transfer_fault');await db.query('RELEASE SAVEPOINT qa_transfer_fault');}
 });
 it('actual full-order transfer waits on prospective branch before row locks, unrelated scope independent, native rollback restores placement',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_transfer_wait_setup');
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  let writing:Promise<Result>|null=null,waiting:Promise<{ok:boolean;error?:unknown}>|null=null,started=false,released=false;
  try{
   const source=await table(),target=await table(),order=await create(source);
   const original=await placement(order,source,target),base=await stock();
   const dbPid=(await db.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const waiterPid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){
    for(let i=0;i<40;i++){
     const s=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
     if(s.rows[0].waiting)return true;
     await new Promise(resolve=>setTimeout(resolve,25));
    }return false;
   }
   await db.query('SAVEPOINT qa_transfer_wait');started=true;await db.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   writing=move(order,target);void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');expect(await writing).toMatchObject({success:true,target_table_id:target});
   expect(await revision()).toBe(1);expect(await stock()).toBe(base);
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(error=>({ok:false,error}));
   expect(await waitForLock(waiterPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_transfer_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});expect(await revision()).toBe(0);expect(await placement(order,source,target)).toEqual(original);expect(await stock()).toBe(base);
  }finally{
   if(writing&&!waiting){await waiter.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(started&&!released)await db.query('ROLLBACK TO SAVEPOINT qa_transfer_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});await waiter.end();await observer.end();
   await db.query('ROLLBACK TO SAVEPOINT qa_transfer_wait_setup');await db.query('RELEASE SAVEPOINT qa_transfer_wait_setup');
  }
  expect(await revision()).toBe(0);
 },30000);
});
