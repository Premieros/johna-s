/**
 * QA only: actual procurement create/approve/receive source-first prototype.
 * Installed canonical definitions are overlaid ONLY in owned local transaction.
 * No production migration or live operation; every definition/fixture rolls back.
 * Two-phase test guard acquires selected scope before existing purchase-row
 * lock, advances revision only on successful canonical operation.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-source-first-procurement:'+branch;
type Result={success?:boolean;error?:string;purchase_id?:string;receipt_id?:string;status?:string;fully_received?:boolean;items_added?:number};

describe.skipIf(!local)('QA actual procurement order and receiving source-first revision, never installed',()=>{
 let db:pg.Client,ids:RlsIds,available=false,product='',raw='',supplier='';
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);
  if(!available)return;
  // Shared RLS seed inserts managed payments for both fixture branches.
  // Its outer transaction outlives simulated independent RPC requests,
  // unlike the normal request transaction boundary. Verify the inherited
  // context is exactly the unrelated seed payment before resetting only
  // that transaction-local metadata; never remove or modify payment history.
  const inherited=(await db.query<{context:string|null;payment_id:string;amount:string;allocation_mode:string;branch_id:string;supplier_id:string}>(
   "SELECT current_setting('app.current_supplier_payment_id',true) AS context,id::text AS payment_id,amount::text,allocation_mode,branch_id,supplier_id FROM public.supplier_payments WHERE id=$1",
   [ids.rows.supplier_payments.other])).rows[0];
  expect(inherited).toMatchObject({context:ids.rows.supplier_payments.other,payment_id:ids.rows.supplier_payments.other,allocation_mode:'managed',branch_id:ids.branchB,supplier_id:ids.suppB});
  expect(Number(inherited.amount)).toBe(10);
  const seedPayments=await seededPaymentHistory();
  expect(seedPayments.payments).toHaveLength(2);
  await db.query("SELECT set_config('app.current_supplier_payment_id','',true)");
  expect((await db.query("SELECT current_setting('app.current_supplier_payment_id',true) AS context")).rows[0].context).toBe('');
  expect(await seededPaymentHistory()).toEqual(seedPayments);
  product=randomUUID();raw=randomUUID();supplier=randomUUID();const unit=randomUUID();
  await db.query('INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,$3,10,20,true)',[product,'QA procurement product '+product,ids.branchA]);
  await db.query('INSERT INTO public.suppliers(id,name,branch_id) VALUES($1,$2,$3)',[supplier,'QA procurement supplier '+supplier,ids.branchA]);
  await db.query("INSERT INTO public.units(id,code,name,symbol,is_active) VALUES($1,$2,'Gram','جم',true)",[unit,'QA-G-'+unit]);
  await db.query('INSERT INTO public.raw_materials(id,code,name,unit_id,min_stock,default_cost,is_active,branch_id) VALUES($1,$2,$3,$4,0,0,true,$5)',[raw,'QA-RM-'+raw,'QA procurement raw',unit,ids.branchA]);
  await db.query(`
   CREATE TABLE private.qa_procurement_revision(
    branch_id uuid PRIMARY KEY REFERENCES public.branches(id),revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0)
   );
   REVOKE ALL ON TABLE private.qa_procurement_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_procurement_lock(p_branch uuid) RETURNS void
   LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     -- Existing canonical application permission and exact scoped branch.
     -- Never grants authority. Canonical writer revalidates after its own lock.
     IF auth.uid() IS NULL OR NOT public.can_permission('purchases.manage') OR NOT public.user_may_access_branch(p_branch)
     THEN RETURN; END IF;
     -- Test advisory key lets independent fixture sessions observe the guard;
     -- real implementation still needs a shared durable scope-row protocol.
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-source-first-procurement:'||p_branch::text,0));
     PERFORM 1 FROM private.qa_procurement_revision WHERE branch_id=p_branch FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_PROCUREMENT_SCOPE_NOT_INITIALIZED'; END IF;
   END; $q$;
   CREATE FUNCTION private.qa_procurement_lock_purchase(p_purchase uuid) RETURNS void
   LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   DECLARE target uuid;
   BEGIN
     SELECT branch_id INTO target FROM public.purchases WHERE id=p_purchase;
     IF target IS NOT NULL THEN PERFORM private.qa_procurement_lock(target); END IF;
   END; $q$;
   CREATE FUNCTION private.qa_procurement_touch_success(p_branch uuid) RETURNS void
   LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     UPDATE private.qa_procurement_revision SET revision=revision+1 WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_PROCUREMENT_SCOPE_NOT_INITIALIZED'; END IF;
   END; $q$;
   REVOKE ALL ON FUNCTION private.qa_procurement_lock(uuid),private.qa_procurement_lock_purchase(uuid),private.qa_procurement_touch_success(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_procurement_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  const rowLock='SELECT * INTO v_purchase FROM public.purchases WHERE id = p_purchase_id FOR UPDATE;';
  const overlays=[
   {signature:'public.create_purchase_order(uuid,uuid,uuid,text,text,jsonb,uuid)',
    first:"v_number := (public.next_document_number('purchase')->>'number')::text;",
    acquire:'PERFORM private.qa_procurement_lock(p_branch_id);',
    done:"RETURN jsonb_build_object('success', true, 'purchase_id', v_purchase_id,",
    touch:'PERFORM private.qa_procurement_touch_success(p_branch_id);'},
   {signature:'public.update_purchase_order_status(uuid,text)',
    first:rowLock,acquire:'PERFORM private.qa_procurement_lock_purchase(p_purchase_id);',
    done:"RETURN jsonb_build_object('success', true, 'purchase_id', p_purchase_id, 'status', p_status);",
    touch:'PERFORM private.qa_procurement_touch_success(v_purchase.branch_id);'},
   {signature:'public.receive_purchase_order(uuid,jsonb)',
    // 20260924010000 already resolves and validates the source branch
    // before its separate multiline locked re-read. Preserve both.
    first:'SELECT * INTO v_purchase\n    FROM public.purchases\n    WHERE id = p_purchase_id\n    FOR UPDATE;',
    acquire:'PERFORM private.qa_procurement_lock(v_purchase.branch_id);',
    done:"RETURN jsonb_build_object('success', true, 'receipt_id', v_receipt_id,",
    touch:'PERFORM private.qa_procurement_touch_success(v_purchase.branch_id);'},
  ];
  for(const spec of overlays){
   const def=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[spec.signature])).rows[0].definition;
   expect(def.split(spec.first).length,spec.signature+' acquire marker').toBe(2);
   expect(def.split(spec.done).length,spec.signature+' success marker').toBe(2);
   expect(def.indexOf(spec.first)).toBeLessThan(def.indexOf(spec.done));
   await db.query(def.replace(spec.first,spec.acquire+'\n    '+spec.first).replace(spec.done,spec.touch+'\n    '+spec.done));
  }
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function seededPaymentHistory(){
  const seedIds=[ids.rows.supplier_payments.own,ids.rows.supplier_payments.other];
  const payments=(await db.query('SELECT to_jsonb(p) AS payment FROM public.supplier_payments p WHERE id=ANY($1::uuid[]) ORDER BY id',[seedIds])).rows;
  const allocations=(await db.query('SELECT to_jsonb(a) AS allocation FROM public.supplier_payment_allocations a WHERE supplier_payment_id=ANY($1::uuid[]) ORDER BY id',[seedIds])).rows;
  return {payments,allocations};
 }
 async function revision(branch=ids.branchA){
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_procurement_revision WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function invoke(sql:string,args:unknown[]){
  const r=await runAsPersist(db,ids.users.super_admin,sql,args);
  expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 async function create(method='credit',notes='QA procurement',includeRaw=true){
  const items=[{product_id:product,quantity:4,unit_cost:10,unit_name:'piece'},...(includeRaw?[{raw_material_id:raw,quantity:2,unit_cost:30,unit_name:'kg'}]:[])];
  return invoke('SELECT public.create_purchase_order($1,$2,$3,$4,$5,$6::jsonb,NULL) AS result',[ids.branchA,supplier,ids.whA,method,notes,JSON.stringify(items)]);
 }
 async function change(id:string,status:string){
  return invoke('SELECT public.update_purchase_order_status($1,$2) AS result',[id,status]);
 }
 async function receive(id:string,lines:Array<{purchase_item_id:string;quantity_received:number}>){
  return invoke('SELECT public.receive_purchase_order($1,$2::jsonb) AS result',[id,JSON.stringify(lines)]);
 }
 async function source(id:string){
  return (await db.query<{status:string;paid_amount:string;payment_method:string;total:string}>('SELECT status,paid_amount,payment_method,total FROM public.purchases WHERE id=$1',[id])).rows[0];
 }
 async function items(id:string){
  return (await db.query<{id:string;product_id:string|null;raw_material_id:string|null;received_quantity:string}>('SELECT id,product_id,raw_material_id,received_quantity FROM public.purchase_items WHERE purchase_id=$1',[id])).rows;
 }
 async function stock(){
  const result=(await db.query<{product_qty:string;raw_qty:string}>(`
   SELECT (SELECT COALESCE(sum(quantity),0)::text FROM public.inventory_batches WHERE product_id=$1 AND branch_id=$3 AND warehouse_id=$4) AS product_qty,
    (SELECT COALESCE(sum(quantity),0)::text FROM public.raw_material_warehouse_inventory WHERE raw_material_id=$2 AND branch_id=$3 AND warehouse_id=$4) AS raw_qty`,[product,raw,ids.branchA,ids.whA])).rows[0];
  return [Number(result.product_qty),Number(result.raw_qty)];
 }
 async function receipts(id:string){
  return (await db.query<{n:number}>('SELECT count(*)::int AS n FROM public.purchase_receipts WHERE purchase_id=$1',[id])).rows[0].n;
 }
 async function closeDigest(){
  return (await db.query<{digest:string}>("SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) AS digest FROM public.daily_closes x WHERE branch_id=$1",[ids.branchA])).rows[0].digest;
 }
 it('actual credit PO lifecycle and partial/full product/raw receiving advance once each; refused transition/overreceipt do not',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock(),closed=await closeDigest();
  await db.query('SAVEPOINT qa_procurement_lifecycle');
  try{
   const created=await create();expect(created).toMatchObject({success:true,items_added:2});
   const id=created.purchase_id!;expect(await revision()).toBe(1);expect(await source(id)).toMatchObject({status:'draft',payment_method:'credit'});
   expect(Number((await source(id)).paid_amount)).toBe(0);expect(await stock()).toEqual(base);
   expect(await change(id,'approved')).toMatchObject({success:false,error:'BAD_TRANSITION'});expect(await revision()).toBe(1);
   expect(await change(id,'submitted')).toMatchObject({success:true,status:'submitted'});expect(await revision()).toBe(2);
   expect(await change(id,'approved')).toMatchObject({success:true,status:'approved'});expect(await revision()).toBe(3);
   const rows=await items(id),p=rows.find(x=>x.product_id===product)!,r=rows.find(x=>x.raw_material_id===raw)!;
   expect(await receive(id,[{purchase_item_id:p.id,quantity_received:5}])).toMatchObject({success:false,error:'OVER_RECEIPT'});
   expect(await revision()).toBe(3);expect(await receipts(id)).toBe(0);
   const part=await receive(id,[{purchase_item_id:p.id,quantity_received:2},{purchase_item_id:r.id,quantity_received:1}]);
   expect(part).toMatchObject({success:true,status:'partial',fully_received:false});
   expect(await revision()).toBe(4);expect(await receipts(id)).toBe(1);
   expect(await stock()).toEqual([base[0]+2,base[1]+1000]);
   const full=await receive(id,[{purchase_item_id:p.id,quantity_received:2},{purchase_item_id:r.id,quantity_received:1}]);
   expect(full).toMatchObject({success:true,status:'completed',fully_received:true});
   expect(await revision()).toBe(5);expect(await receipts(id)).toBe(2);
   expect(await stock()).toEqual([base[0]+4,base[1]+2000]);
   expect(Number((await source(id)).paid_amount)).toBe(0);
   expect(await receive(id,[{purchase_item_id:p.id,quantity_received:1}])).toMatchObject({success:false,error:'NOT_RECEIVABLE'});
   expect(await revision()).toBe(5);expect(await revision(ids.branchB)).toBe(0);expect(await closeDigest()).toBe(closed);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_procurement_lifecycle');await db.query('RELEASE SAVEPOINT qa_procurement_lifecycle');}
  expect(await revision()).toBe(0);expect(await stock()).toEqual(base);
 });
 it('cash order final receiving uses canonical stored settlement; draft does not alter stock',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock(),seedHistory=await seededPaymentHistory();
  await db.query('SAVEPOINT qa_procurement_cash');
  try{
   const created=await create('cash','QA cash receiving',false);expect(created.success).toBe(true);
   const id=created.purchase_id!;expect(await stock()).toEqual(base);expect(Number((await source(id)).paid_amount)).toBe(0);
   expect(await change(id,'submitted')).toMatchObject({success:true});expect(await change(id,'approved')).toMatchObject({success:true});
   const [p]=await items(id);
   const received=await receive(id,[{purchase_item_id:p.id,quantity_received:4}]);
   // Synthetic fixture only: retain the canonical detail in failure diagnostics.
   expect(received,'cash PO receipt result: '+JSON.stringify(received)).toMatchObject({success:true,status:'completed'});
   expect(Number((await source(id)).paid_amount)).toBe(40);
   expect(await stock()).toEqual([base[0]+4,base[1]]);expect(await revision()).toBe(4);
   expect(await seededPaymentHistory()).toEqual(seedHistory);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_procurement_cash');await db.query('RELEASE SAVEPOINT qa_procurement_cash');}
 });
 it('ordinary downstream receipt failure leaves revision, order, stock and receipts unchanged',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock();
  await db.query('SAVEPOINT qa_procurement_failure');
  try{
   const created=await create('credit','QA injected receipt failure',false);expect(created.success).toBe(true);
   const id=created.purchase_id!;
   expect(await change(id,'submitted')).toMatchObject({success:true});expect(await change(id,'approved')).toMatchObject({success:true});
   await db.query(`
    CREATE FUNCTION private.qa_procurement_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN IF EXISTS(SELECT 1 FROM public.purchase_items i JOIN public.purchases p ON p.id=i.purchase_id
      WHERE i.id=NEW.purchase_item_id AND p.notes='QA injected receipt failure')
      THEN RAISE EXCEPTION 'QA_RECEIPT_WRITE_FAILURE'; END IF; RETURN NEW; END; $q$;
    CREATE TRIGGER qa_procurement_receipt_failure BEFORE INSERT ON public.purchase_receipt_items FOR EACH ROW EXECUTE FUNCTION private.qa_procurement_receipt_failure();
   `);
   const [p]=await items(id);
   expect(await receive(id,[{purchase_item_id:p.id,quantity_received:1}])).toMatchObject({success:false,error:'TRANSACTION_FAILED'});
   expect(await revision()).toBe(3);expect(await stock()).toEqual(base);expect(await receipts(id)).toBe(0);
   expect(await source(id)).toMatchObject({status:'approved'});
   expect(Number((await items(id))[0].received_quantity)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_procurement_failure');await db.query('RELEASE SAVEPOINT qa_procurement_failure');}
  expect(await revision()).toBe(0);
 });
 it('ordinary receiver waits on pre-held prospective scope before canonical purchase row; then holds scope until rollback',async ctx=>{
  if(!available)return ctx.skip();
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  const base=await stock(),id=randomUUID(),item=randomUUID();
  // Existing approved order fixture only; no prior guard acquired in this
  // top transaction, so the actual receive operation must acquire its own.
  await db.query(`INSERT INTO public.purchases(id,invoice_number,supplier_id,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status)
   VALUES($1,$2,$3,$4,$5,40,0,0,40,0,'credit','approved')`,[id,'QA-WAIT-'+id,supplier,ids.branchA,ids.whA]);
  await db.query(`INSERT INTO public.purchase_items(id,purchase_id,product_id,unit_name,quantity,unit_cost,total)
   VALUES($1,$2,$3,'piece',4,10,40)`,[item,id,product]);
  const dbPid=(await db.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const waiterPid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  async function waitForLock(pid:number){
   for(let i=0;i<40;i++){
    const state=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
    if(state.rows[0].waiting)return true;
    await new Promise(resolve=>setTimeout(resolve,25));
   }
   return false;
  }
  await db.query('SAVEPOINT qa_procurement_wait');await db.query("SET LOCAL lock_timeout='5s'");
  await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
  let receiving:Promise<Result>|null=null,waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false;
  try{
   await waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   receiving=receive(id,[{purchase_item_id:item,quantity_received:1}]);
   // Handle rejection immediately; test still checks actual completed result.
   void receiving.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');
   expect(await receiving).toMatchObject({success:true,status:'partial'});
   expect(await revision()).toBe(1);expect(await receipts(id)).toBe(1);expect(await stock()).toEqual([base[0]+1,base[1]]);
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(error=>({ok:false,error}));
   expect(await waitForLock(waiterPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_procurement_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});
   expect(await revision()).toBe(0);expect(await stock()).toEqual(base);expect(await receipts(id)).toBe(0);
   expect(await source(id)).toMatchObject({status:'approved'});
  }finally{
   // If an earlier assertion failed while the receiver was waiting, first
   // release the external guard so the native operation can resolve.
   if(receiving&&!waiting){await waiter.query('ROLLBACK').catch(()=>{});await receiving.catch(()=>{});}
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_procurement_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});
   await db.query('RELEASE SAVEPOINT qa_procurement_wait').catch(()=>{});
   await waiter.end();await observer.end();
  }
 },30000);
});
