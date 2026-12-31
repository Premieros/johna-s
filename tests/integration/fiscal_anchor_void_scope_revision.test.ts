/**
 * Native synthetic approved sent-item void scope-first replay. Current canonical API and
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
const scope=(branch:string)=>'qa-source-first-void:'+branch;
type Result={success?:boolean;error?:string;request_id?:string;items_sent_count?:number;all_sent?:boolean;order_id?:string;sent?:Array<{send_id:string;quantity:number;current_quantity:number;station_code:string}>};

describe.skipIf(!local)('QA actual approved sent-item void scope-first revision, never installed',()=>{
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
   CREATE TABLE private.qa_void_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_void_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_void_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-source-first-void:'||p_branch::text,0));
     PERFORM 1 FROM private.qa_void_revision WHERE branch_id=p_branch FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_VOID_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   CREATE FUNCTION private.qa_void_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     UPDATE private.qa_void_revision SET revision=revision+1 WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_VOID_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_void_lock(uuid),private.qa_void_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_void_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  await db.query(`
    CREATE FUNCTION private.qa_void_order_lock(p_order uuid) RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
    DECLARE b uuid;
    BEGIN
      SELECT branch_id INTO b FROM public.orders WHERE id=p_order;
      IF b IS NOT NULL AND auth.uid() IS NOT NULL AND public.user_may_access_branch(b) THEN
        PERFORM private.qa_void_lock(b);RETURN b;
      END IF;
      RETURN NULL;
    END;$q$;
    REVOKE ALL ON FUNCTION private.qa_void_order_lock(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  const sig='public.cancel_sent_order_item_exact(uuid,uuid,numeric,text)';
  const def=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[sig])).rows[0].definition;
  const decl='DECLARE\n  v_user public.users%ROWTYPE;';
  const acquire='SELECT * INTO v_order\n  FROM public.orders\n  WHERE id = p_order_id\n  FOR UPDATE;';
  const itemLock='SELECT oi.* INTO v_item';
  const success="RETURN jsonb_build_object(\n    'success', true,\n    'order_id', p_order_id,";
  for(const marker of [decl,acquire,itemLock,success])expect(def.split(marker).length,marker).toBe(2);
  expect(def.indexOf(acquire)).toBeGreaterThan(def.indexOf("'USER_NOT_FOUND'"));
  expect(def.indexOf(acquire)).toBeLessThan(def.indexOf(itemLock));
  await db.query(def
   .replace(decl,decl+'\n  v_qa_scope uuid;')
   .replace(acquire,'v_qa_scope:=private.qa_void_order_lock(p_order_id);\n  '+acquire)
   .replace(itemLock,"IF v_qa_scope IS DISTINCT FROM v_order.branch_id THEN RAISE EXCEPTION 'QA_VOID_SCOPE_CHANGED'; END IF;\n  "+itemLock)
   .replace(success,'PERFORM private.qa_void_touch(v_order.branch_id);\n  '+success));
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
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_void_revision WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function stock(){return rawQtyForUnit(db,unit,ids.branchA,ids.whA);}
 async function evidence(order:string){
  const sends=(await db.query('SELECT id,order_item_id,sent_quantity::float8 AS quantity FROM public.order_kitchen_sends WHERE order_id=$1 ORDER BY order_item_id',[order])).rows;
  const events=(await db.query('SELECT id,sent_quantity::float8 AS quantity,voided_quantity::float8 AS voided,settled_sale_id FROM public.order_kitchen_inventory_events WHERE order_id=$1 ORDER BY id',[order])).rows;
  return {sends,events};
 }
 async function history(){return (await db.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[ids.branchA])).rows;}
 async function requireApproval(){
  await db.query("UPDATE public.roles SET permissions=COALESCE(permissions,'[]'::jsonb)-'pos.void' WHERE role='cashier'");
  const p=await runAsPersist(db,ids.users.cashier,"SELECT public.can_permission('pos.void') AS direct,public.can_permission('approvals.review') AS reviewer");
  expect(p.error).toBeUndefined();expect(p.rows[0]).toEqual({direct:false,reviewer:false});
 }
 async function exact(order:string,item:string,q=1){
  return runAsPersist(db,ids.users.cashier,"SELECT public.cancel_sent_order_item_exact($1,$2,$3,'QA customer changed mind') AS r",[order,item,q]);
 }
 async function voidOk(order:string,item:string,q=1){
  const r=await exact(order,item,q);expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function decide(request:string){
  const r=await runAsPersist(db,ids.users.branch_manager,'SELECT public.decide_manager_approval($1,true,$2) AS r',[request,'QA manager approved void']);
  expect(r.error).toBeUndefined();expect(r.rows[0].r).toMatchObject({success:true,status:'approved'});
 }
 async function approvalStatus(id:string){
  return (await db.query('SELECT status FROM public.approval_requests WHERE id=$1',[id])).rows[0].status;
 }
 async function voids(order:string){
  return (await db.query('SELECT order_item_id,quantity::float8 AS quantity,approval_request_id FROM public.order_kitchen_voids WHERE order_id=$1 ORDER BY id',[order])).rows;
 }
 async function itemQuantity(item:string){
  return (await db.query('SELECT quantity::float8 AS qty FROM public.order_items WHERE id=$1',[item])).rows[0]?.qty;
 }
 it('actual approved partial and final sent-line void restore raw once and use one revision per stock effect',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock(),closed=await history();
  await db.query('SAVEPOINT qa_void_approved');
  try{
   await requireApproval();
   const order=await create(2);expect(await sendOk(order)).toMatchObject({success:true,items_sent_count:1});
   const item=(await db.query<{id:string}>('SELECT id FROM public.order_items WHERE order_id=$1',[order])).rows[0].id;
   expect(await stock()).toBe(base-2);expect(await revision()).toBe(0);
   const pending=await voidOk(order,item);expect(pending,JSON.stringify(pending)).toMatchObject({success:false,error:'MANAGER_APPROVAL_REQUIRED'});
   expect(pending.request_id).toBeTruthy();expect(await revision()).toBe(0);expect(await stock()).toBe(base-2);
   const request=pending.request_id!;await decide(request);
   const original=await evidence(order);
   // Actual void already performs approval consumption and stock restore.
   // A fault at final revision must roll the entire statement back.
   await db.query('SAVEPOINT qa_void_fault');
   try{
    await db.query(`CREATE FUNCTION private.qa_void_revision_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
      BEGIN RAISE EXCEPTION 'QA_VOID_REVISION_WRITE_FAILED'; END;$q$;
      CREATE TRIGGER qa_void_revision_failure BEFORE UPDATE ON private.qa_void_revision FOR EACH ROW EXECUTE FUNCTION private.qa_void_revision_failure();`);
    await db.query('SAVEPOINT qa_void_request');
    const failed=await exact(order,item);
    await db.query('ROLLBACK TO SAVEPOINT qa_void_request');await db.query('RELEASE SAVEPOINT qa_void_request');
    expect(failed.error).toContain('QA_VOID_REVISION_WRITE_FAILED');
    expect(await approvalStatus(request)).toBe('approved');expect(await evidence(order)).toEqual(original);
    expect(await voids(order)).toHaveLength(0);expect(await stock()).toBe(base-2);expect(await revision()).toBe(0);
   }finally{await db.query('ROLLBACK TO SAVEPOINT qa_void_fault');await db.query('RELEASE SAVEPOINT qa_void_fault');}
   // The compatibility product wrapper delegates to the exact line once.
   const applied=await runAsPersist(db,ids.users.cashier,"SELECT public.cancel_sent_order_item($1,$2,1,'QA customer changed mind') AS r",[order,product]);
   expect(applied.error).toBeUndefined();expect(applied.rows[0].r,JSON.stringify(applied.rows[0].r)).toMatchObject({success:true,remaining_quantity:1,inventory_changed:true});
   expect(await approvalStatus(request)).toBe('consumed');expect(await stock()).toBe(base-1);expect(await revision()).toBe(1);expect(await itemQuantity(item)).toBe(1);
   expect(await voids(order)).toEqual([{order_item_id:item,quantity:1,approval_request_id:request}]);
   expect(await sendOk(order)).toMatchObject({success:true,items_sent_count:0});expect(await stock()).toBe(base-1);
   const repeated=await voidOk(order,item);
   // No durable generic refund-like retry identity exists: another actual
   // void of remaining stock requires its own authorization, not reused approval.
   expect(repeated).toMatchObject({success:false,error:'MANAGER_APPROVAL_REQUIRED'});
   expect(repeated.request_id).toBeTruthy();expect(repeated.request_id).not.toBe(request);
   expect(await revision()).toBe(1);expect(await stock()).toBe(base-1);
   await decide(repeated.request_id!);
   const final=await voidOk(order,item);expect(final,JSON.stringify(final)).toMatchObject({success:true,remaining_quantity:0,inventory_changed:true});
   expect(await stock()).toBe(base);expect(await revision()).toBe(2);
   expect((await db.query('SELECT status,total::float8 AS total FROM public.orders WHERE id=$1',[order])).rows[0]).toEqual({status:'cancelled',total:0});
   expect(await approvalStatus(repeated.request_id!)).toBe('consumed');expect(await voids(order)).toHaveLength(2);
   expect(await voidOk(order,item)).toMatchObject({success:false,error:'ORDER_NOT_EDITABLE'});
   expect(await stock()).toBe(base);expect(await revision()).toBe(2);expect(await history()).toEqual(closed);expect(await revision(ids.branchB)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_void_approved');await db.query('RELEASE SAVEPOINT qa_void_approved');}
  expect(await stock()).toBe(base);expect(await revision()).toBe(0);
 });
 it('actual manager-approved void waits on prospective branch before order lock; unrelated scope independent and rollback restores approval and raw',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock();
  await db.query('SAVEPOINT qa_void_wait_setup');
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  let writing:Promise<Result>|null=null,waiting:Promise<{ok:boolean;error?:unknown}>|null=null,started=false,released=false;
  try{
   await requireApproval();
   const order=await create(2);expect(await sendOk(order)).toMatchObject({success:true,items_sent_count:1});
   const item=(await db.query<{id:string}>('SELECT id FROM public.order_items WHERE order_id=$1',[order])).rows[0].id;
   // Ordinary explicit approval request path prepares the approved fixture
   // without invoking the new prospective void guard first.
   const req=await runAsPersist(db,ids.users.cashier,'SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) AS r',
    ['cancel_sent_item','order_item',item,JSON.stringify({order_id:order,order_item_id:item,product_id:product,product_name:'QA kitchen product',quantity:1}),'QA customer changed mind']);
   expect(req.error).toBeUndefined();expect(req.rows[0].r).toMatchObject({success:true});
   const request=(req.rows[0].r as Result).request_id!;await decide(request);
   const original=await evidence(order);
   const dbPid=(await db.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const waiterPid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){
    for(let i=0;i<40;i++){
     const s=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
     if(s.rows[0].waiting)return true;
     await new Promise(resolve=>setTimeout(resolve,25));
    }return false;
   }
   await db.query('SAVEPOINT qa_void_wait');started=true;await db.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   writing=voidOk(order,item);void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');expect(await writing).toMatchObject({success:true,remaining_quantity:1});
   expect(await stock()).toBe(base-1);expect(await revision()).toBe(1);
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(error=>({ok:false,error}));
   expect(await waitForLock(waiterPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_void_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});expect(await stock()).toBe(base-2);expect(await revision()).toBe(0);
   expect(await approvalStatus(request)).toBe('approved');expect(await evidence(order)).toEqual(original);expect(await voids(order)).toHaveLength(0);
  }finally{
   if(writing&&!waiting){await waiter.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(started&&!released)await db.query('ROLLBACK TO SAVEPOINT qa_void_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});await waiter.end();await observer.end();
   await db.query('ROLLBACK TO SAVEPOINT qa_void_wait_setup');await db.query('RELEASE SAVEPOINT qa_void_wait_setup');
  }
  expect(await stock()).toBe(base);expect(await revision()).toBe(0);
 },30000);
});
