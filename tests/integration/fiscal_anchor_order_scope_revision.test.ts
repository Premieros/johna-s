/**
 * Native synthetic order creation/edit scope-first replay. Current canonical API and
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
const scope=(branch:string)=>'qa-source-first-order:'+branch;
type Result={success?:boolean;items_sent_count?:number;all_sent?:boolean;order_id?:string;sent?:Array<{send_id:string;quantity:number;current_quantity:number;station_code:string}>};

describe.skipIf(!local)('QA actual order creation and edit scope-first revision, never installed',()=>{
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
   CREATE TABLE private.qa_order_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_order_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_order_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-source-first-order:'||p_branch::text,0));
     PERFORM 1 FROM private.qa_order_revision WHERE branch_id=p_branch FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_ORDER_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   CREATE FUNCTION private.qa_order_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     UPDATE private.qa_order_revision SET revision=revision+1 WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_ORDER_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_order_lock(uuid),private.qa_order_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_order_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  // Create: after existing caller/type/branch contract, before table and
  // document writes. Edit: resolve an eligible scope, acquire before the
  // existing order-row lock and verify exact branch after canonical re-read.
  const createSig='public.create_order(uuid,text,uuid,uuid,integer,text,jsonb,numeric,numeric,text,numeric,numeric,uuid)';
  const createDef=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[createSig])).rows[0].definition;
  const createFirst='IF p_table_id IS NOT NULL AND NOT EXISTS (';
  const created="RETURN jsonb_build_object('success', true, 'order_id', v_order_id, 'order_number', v_number->>'number');";
  expect(createDef.split(createFirst).length).toBe(2);expect(createDef.split(created).length).toBe(2);
  expect(createDef.indexOf(createFirst)).toBeGreaterThan(createDef.indexOf("'BRANCH_MISMATCH'"));
  expect(createDef.indexOf(createFirst)).toBeLessThan(createDef.indexOf("v_number := public.next_document_number"));
  await db.query(createDef.replace(createFirst,'PERFORM private.qa_order_lock(p_branch_id);\n    '+createFirst)
    .replace(created,'PERFORM private.qa_order_touch(p_branch_id);\n    '+created));
  await db.query(`
    CREATE FUNCTION private.qa_order_edit_lock(p_order uuid) RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
    DECLARE b uuid;owner_id uuid;
    BEGIN
      SELECT branch_id,cashier_id INTO b,owner_id FROM public.orders WHERE id=p_order;
      IF b IS NOT NULL AND auth.uid() IS NOT NULL AND public.can_permission('pos.order.edit')
        AND public.user_may_access_branch(b) AND (owner_id=auth.uid() OR public.can_manage_other_pos_orders()) THEN
        PERFORM private.qa_order_lock(b);RETURN b;
      END IF;
      RETURN NULL;
    END;$q$;
    REVOKE ALL ON FUNCTION private.qa_order_edit_lock(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  const editSig='public.update_order(uuid,text,uuid,uuid,integer,text,jsonb,numeric,numeric,text,numeric,numeric,text)';
  const editDef=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[editSig])).rows[0].definition;
  const declaration='DECLARE\n  v_branch_id uuid;';
  const editFirst='SELECT branch_id, table_id, status, cashier_id\n    INTO v_branch_id, v_old_table, v_old_status, v_owner_id\n    FROM public.orders\n    WHERE id = p_order_id\n    FOR UPDATE;';
  const editWrite='UPDATE public.orders SET\n      order_type =';
  const edited="RETURN jsonb_build_object('success', true, 'order_id', p_order_id, 'status', p_status);";
  for(const marker of [declaration,editFirst,editWrite,edited])expect(editDef.split(marker).length,marker).toBe(2);
  expect(editDef.indexOf(editFirst)).toBeLessThan(editDef.indexOf(editWrite));
  await db.query(editDef.replace(declaration,declaration+'\n  v_qa_scope uuid;')
    .replace(editFirst,'v_qa_scope:=private.qa_order_edit_lock(p_order_id);\n    '+editFirst)
    .replace(editWrite,"IF v_qa_scope IS DISTINCT FROM v_branch_id THEN RAISE EXCEPTION 'QA_ORDER_EDIT_SCOPE_CHANGED'; END IF;\n    "+editWrite)
    .replace(edited,'PERFORM private.qa_order_touch(v_branch_id);\n    '+edited));
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 function cart(q:number){
  return JSON.stringify([{product_id:product,unit_name:'piece',quantity:q,unit_price:20,discount_amount:0,bonus_quantity:0,total:q*20}]);
 }
 async function createResult(q=1){
  const r=await runAsPersist(db,ids.users.cashier,"SELECT public.create_order($1,'takeaway',NULL,NULL,NULL,NULL,$2::jsonb,$3,0,'amount',0,$3,$4) AS r",[ids.branchA,cart(q),q*20,ids.users.cashier]);
  expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function create(q=1){
  const result=await createResult(q);expect(result,JSON.stringify(result)).toMatchObject({success:true});return result.order_id!;
 }
 async function updateResult(order:string,q:number){
  const r=await runAsPersist(db,ids.users.cashier,"SELECT public.update_order($1,'takeaway',NULL,NULL,NULL,NULL,$2::jsonb,$3,0,'amount',0,$3,'open') AS r",[order,cart(q),q*20]);
  expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function update(order:string,q:number){
  const r=await updateResult(order,q);expect(r,JSON.stringify(r)).toMatchObject({success:true});return r;
 }
 async function revision(branch=ids.branchA){
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_order_revision WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function stock(){return rawQtyForUnit(db,unit,ids.branchA,ids.whA);}
 async function evidence(order:string){
  const sends=(await db.query('SELECT id,order_item_id,sent_quantity::float8 AS quantity FROM public.order_kitchen_sends WHERE order_id=$1 ORDER BY order_item_id',[order])).rows;
  const events=(await db.query('SELECT id,sent_quantity::float8 AS quantity,voided_quantity::float8 AS voided,settled_sale_id FROM public.order_kitchen_inventory_events WHERE order_id=$1 ORDER BY id',[order])).rows;
  return {sends,events};
 }
 async function history(){return (await db.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[ids.branchA])).rows;}
 async function orderState(order:string){
  const header=(await db.query('SELECT branch_id,cashier_id,status,total::float8 AS total FROM public.orders WHERE id=$1',[order])).rows;
  const lines=(await db.query('SELECT id,product_id,quantity::float8 AS quantity,total::float8 AS total FROM public.order_items WHERE order_id=$1 ORDER BY id',[order])).rows;
  return {header,lines};
 }
 async function orderCount(){
  return (await db.query<{n:number}>('SELECT count(*)::int AS n FROM public.orders WHERE branch_id=$1',[ids.branchA])).rows[0].n;
 }
 it('actual create and accepted edit touch once each; repeated same cart preserves line/order identity without inventory movement',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock(),closed=await history(),count=await orderCount();
  await db.query('SAVEPOINT qa_order_success');
  try{
   expect(await createResult(0)).toMatchObject({success:false});expect(await revision()).toBe(0);expect(await orderCount()).toBe(count);
   const order=await create(1),initial=await orderState(order);
   expect(initial.header).toEqual([{branch_id:ids.branchA,cashier_id:ids.users.cashier,status:'open',total:20}]);
   expect(initial.lines).toHaveLength(1);expect(initial.lines[0]).toMatchObject({product_id:product,quantity:1,total:20});
   expect(await revision()).toBe(1);expect(await stock()).toBe(base);expect(await orderCount()).toBe(count+1);
   await update(order,2);const changed=await orderState(order);
   expect(changed.header[0].total).toBe(40);expect(changed.lines).toEqual([{id:initial.lines[0].id,product_id:product,quantity:2,total:40}]);
   expect(await revision()).toBe(2);expect(await stock()).toBe(base);
   await update(order,2);
   // Existing update accepts a real repeated save, so conservatively advance
   // once, rather than invent a durable idempotency token for order edits.
   expect(await orderState(order)).toEqual(changed);expect(await revision()).toBe(3);
   expect(await updateResult(order,0)).toMatchObject({success:false});
   expect(await orderState(order)).toEqual(changed);expect(await revision()).toBe(3);
   expect(await orderCount()).toBe(count+1);expect(await stock()).toBe(base);expect(await evidence(order)).toEqual({sends:[],events:[]});
   expect(await history()).toEqual(closed);expect(await revision(ids.branchB)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_order_success');await db.query('RELEASE SAVEPOINT qa_order_success');}
  expect(await orderCount()).toBe(count);expect(await revision()).toBe(0);
 });
 it('revision write fault atomically rolls back actual create and edit, no partial row or inventory effect',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_order_fault');
  try{
   const order=await create(1),original=await orderState(order),count=await orderCount(),base=await stock();
   await db.query(`CREATE FUNCTION private.qa_order_revision_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
   BEGIN RAISE EXCEPTION 'QA_ORDER_REVISION_WRITE_FAILED'; END;$q$;
   CREATE TRIGGER qa_order_revision_failure BEFORE UPDATE ON private.qa_order_revision FOR EACH ROW EXECUTE FUNCTION private.qa_order_revision_failure();`);
   const failedCreate=await createResult(2),failedEdit=await updateResult(order,2);
   expect(failedCreate,JSON.stringify(failedCreate)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_ORDER_REVISION_WRITE_FAILED'});
   expect(failedEdit,JSON.stringify(failedEdit)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_ORDER_REVISION_WRITE_FAILED'});
   expect(await orderCount()).toBe(count);expect(await orderState(order)).toEqual(original);
   expect(await revision()).toBe(1);expect(await stock()).toBe(base);expect(await evidence(order)).toEqual({sends:[],events:[]});
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_order_fault');await db.query('RELEASE SAVEPOINT qa_order_fault');}
  expect(await revision()).toBe(0);
 });
 it('actual edit of legitimate seeded order waits on branch scope before row lock; unrelated scope independent and rollback restores order',async ctx=>{
  if(!available)return ctx.skip();
  const order=ids.rows.orders.own,original=await orderState(order),base=await stock();
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  let writing:Promise<Result>|null=null,waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false;
  try{
   const dbPid=(await db.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const waiterPid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){
    for(let i=0;i<40;i++){
     const s=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
     if(s.rows[0].waiting)return true;
     await new Promise(resolve=>setTimeout(resolve,25));
    }return false;
   }
   await db.query('SAVEPOINT qa_order_wait');await db.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   writing=update(order,2);void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');expect(await writing).toMatchObject({success:true,order_id:order});
   expect(await revision()).toBe(1);expect(await stock()).toBe(base);
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(error=>({ok:false,error}));
   expect(await waitForLock(waiterPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_order_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});expect(await revision()).toBe(0);
   expect(await orderState(order)).toEqual(original);expect(await stock()).toBe(base);
  }finally{
   if(writing&&!waiting){await waiter.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_order_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});await waiter.end();await observer.end();
   await db.query('RELEASE SAVEPOINT qa_order_wait');
  }
 },30000);
});
