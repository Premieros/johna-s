/**
 * Actual approved post-sale payment correction, scope-first native QA only.
 * Underlying sale functions and all existing permission/stock/payment rules
 * remain unchanged. Temporary definitions and synthetic fixtures roll back.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {attachRawComponentToUnit} from './componentTestFixtures';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-source-first-payment-correction:'+branch;
type Result={success?:boolean;idempotent_replay?:boolean;sale_id?:string;invoice_number?:string;error?:string;split?:boolean};

describe.skipIf(!local)('QA actual payment correction scope-first revisions, never installed',()=>{
 let db:pg.Client,ids:RlsIds,available=false;
 const product=randomUUID(),unit=randomUUID();
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  await db.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[ids.whA,ids.branchA]);
  await db.query('INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,$3,10,20,true)',[product,'QA checkout product',ids.branchA]);
  await db.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA checkout unit','ready',$3,10,20,true)",[unit,'QA-CHECKOUT-'+unit,ids.branchA]);
  await db.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[product,unit]);
  await db.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,10,10)',[unit,ids.branchA,ids.whA]);
  await attachRawComponentToUnit(db,unit,ids.branchA,ids.whA,10,10);
  await db.query('UPDATE public.settings SET tax_enabled=false,tax_rate=0');
  // An original historical close must remain untouched by new checkout.
  await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
   VALUES($1,CURRENT_DATE-7,'closed',now()-interval '7 days',jsonb_build_object('sentinel','QA original close'))`,[ids.branchA]);
  await db.query(`
   CREATE TABLE private.qa_payment_correction_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_payment_correction_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_payment_correction_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-source-first-payment-correction:'||p_branch::text,0));
     PERFORM 1 FROM private.qa_payment_correction_revision WHERE branch_id=p_branch FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_PAYMENT_CORRECTION_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   CREATE FUNCTION private.qa_payment_correction_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     UPDATE private.qa_payment_correction_revision SET revision=revision+1 WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_PAYMENT_CORRECTION_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_payment_correction_lock(uuid),private.qa_payment_correction_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_payment_correction_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  await db.query(`
   CREATE FUNCTION private.qa_payment_correction_sale_scope(p_sale uuid) RETURNS uuid
   LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   DECLARE b uuid;
   BEGIN
     SELECT branch_id INTO b FROM public.sales WHERE id=p_sale;
     IF b IS NOT NULL AND auth.uid() IS NOT NULL AND public.user_may_access_branch(b) THEN
       PERFORM private.qa_payment_correction_lock(b);RETURN b;
     END IF;
     RETURN NULL;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_payment_correction_sale_scope(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  const sig='public.change_sale_payment_method(uuid,text,text)';
  const def=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[sig])).rows[0].definition;
  const decl='DECLARE\n  v_uid uuid := auth.uid();';
  const acquire='SELECT id, branch_id, payment_method, paid_amount, status, invoice_number\n    INTO v_sale\n  FROM public.sales\n  WHERE id = p_sale_id\n  FOR UPDATE;';
  const recheck="IF lower(COALESCE(v_sale.payment_method, 'cash')) = p_new_method THEN";
  const success="RETURN jsonb_build_object('success', true, 'sale_id', p_sale_id,\n    'old_method', v_sale.payment_method, 'payment_method', p_new_method);";
  for(const marker of [decl,acquire,recheck,success])expect(def.split(marker).length,marker).toBe(2);
  expect(def.indexOf(acquire)).toBeLessThan(def.indexOf(recheck));expect(def.indexOf(recheck)).toBeGreaterThan(def.indexOf("'BRANCH_MISMATCH'"));
  await db.query(def.replace(decl,decl+'\n  v_qa_scope uuid;')
   .replace(acquire,'v_qa_scope:=private.qa_payment_correction_sale_scope(p_sale_id);\n  '+acquire)
   .replace(recheck,"IF v_qa_scope IS DISTINCT FROM v_sale.branch_id THEN RAISE EXCEPTION 'QA_PAYMENT_CORRECTION_SCOPE_CHANGED'; END IF;\n  "+recheck)
   .replace(success,'PERFORM private.qa_payment_correction_touch(v_sale.branch_id);\n  '+success));
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function checkout(key:string,invoice:string,split=false,paid=20){
  const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
  const tender=split?JSON.stringify([{payment_method:'cash',amount:5},{payment_method:'card',amount:paid-5}]):paid;
  const fn=split?'process_sale_split_idempotent':'process_sale_idempotent';
  const args=split?'p_payments := $6::jsonb':"p_paid_amount := $6::numeric,p_payment_method := 'cash'";
  return runAsPersist(db,ids.users.cashier,`SELECT public.${fn}(
    p_client_operation_key := $1,p_invoice_number := $2,p_branch_id := $3,p_warehouse_id := $4,
    p_customer_id := NULL,p_salesperson_id := NULL,p_subtotal := 20,p_discount_amount := 0,
    p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,
    ${args},p_status := 'completed',p_items := $5::jsonb,p_shift_id := $7,
    p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL
  ) AS r`,[key,invoice,ids.branchA,ids.whA,items,tender,ids.shiftA]);
 }
 async function pay(key:string,invoice:string,split=false,paid=20){
  const result=await checkout(key,invoice,split,paid);expect(result.error).toBeUndefined();return result.rows[0].r as Result;
 }
 async function revision(branch=ids.branchA){
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_payment_correction_revision WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function qty(){
  return Number((await db.query<{qty:string}>('SELECT COALESCE(sum(quantity),0)::text AS qty FROM public.inventory_unit_batches WHERE unit_id=$1 AND branch_id=$2 AND warehouse_id=$3',[unit,ids.branchA,ids.whA])).rows[0].qty);
 }
 async function history(){
  return (await db.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[ids.branchA])).rows;
 }
 async function paymentEvidence(id:string){
  const sale=(await db.query('SELECT total::float8 AS total,paid_amount::float8 AS paid,payment_method FROM public.sales WHERE id=$1',[id])).rows;
  const shift=(await db.query('SELECT payment_method,amount::float8 AS amount FROM public.shift_operations WHERE shift_id=$1 AND reference_type=\'sale\' AND reference_id=$2 ORDER BY payment_method',[ids.shiftA,id])).rows;
  const journal=(await db.query<{n:number}>("SELECT count(*)::int AS n FROM public.journal_entries WHERE reference_type='sale' AND reference_id=$1",[id])).rows[0].n;
  const payments=(await db.query('SELECT payment_method,amount::float8 AS amount FROM public.sale_payments WHERE sale_id=$1 ORDER BY payment_method',[id])).rows;
  const collection=(await db.query(`SELECT am.semantic_key AS account,sum(jl.debit)::float8 AS debit
    FROM public.journal_entries je JOIN public.journal_entry_lines jl ON jl.journal_entry_id=je.id
    JOIN public.account_mappings am ON am.account_id=jl.account_id AND am.branch_id=je.branch_id
    WHERE je.reference_type='sale' AND je.reference_id=$1 AND am.semantic_key IN ('cash','bank') AND jl.debit>0
    GROUP BY am.semantic_key ORDER BY am.semantic_key`,[id])).rows;
  return {sale,shift,journal,payments,collection};
 }
 async function correct(sale:string,method:string){
  const r=await runAsPersist(db,ids.users.cashier,"SELECT public.change_sale_payment_method($1,$2,'QA payment correction') AS r",[sale,method]);
  expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function approve(sale:string,method:string){
  const row=(await db.query<{invoice_number:string;payment_method:string}>('SELECT invoice_number,payment_method FROM public.sales WHERE id=$1',[sale])).rows[0];
  const req=await runAsPersist(db,ids.users.cashier,'SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) AS r',
   ['change_payment_method','sale',sale,JSON.stringify({new_method:method,old_method:row.payment_method,invoice_number:row.invoice_number}),'QA payment correction']);
  expect(req.error).toBeUndefined();expect(req.rows[0].r,JSON.stringify(req.rows[0].r)).toMatchObject({success:true});
  const id=(req.rows[0].r as {request_id:string}).request_id;
  const decision=await runAsPersist(db,ids.users.branch_manager,'SELECT public.decide_manager_approval($1,true,$2) AS r',[id,'QA manager payment review']);
  expect(decision.error).toBeUndefined();expect(decision.rows[0].r).toMatchObject({success:true,status:'approved'});
  return id;
 }
 async function approvalStatus(id:string){
  return (await db.query('SELECT status FROM public.approval_requests WHERE id=$1',[id])).rows[0].status;
 }
 it('ordinary approved cash-to-card correction changes exact tender and journal once; unchanged/unsupported/split refusals do not',async ctx=>{
  if(!available)return ctx.skip();
  const base=await qty(),closed=await history();
  await db.query('SAVEPOINT qa_payment_method');
  try{
   const p=await runAsPersist(db,ids.users.cashier,"SELECT public.can_permission('approvals.override') AS override");
   expect(p.error).toBeUndefined();expect(p.rows[0]).toEqual({override:false});
   const first=await pay('method-sale:'+randomUUID(),'QA-METHOD-'+randomUUID());
   expect(first,JSON.stringify(first)).toMatchObject({success:true});
   const sale=first.sale_id!,original=await paymentEvidence(sale);
   expect(original.sale).toEqual([{total:20,paid:20,payment_method:'cash'}]);expect(original.shift).toEqual([{payment_method:'cash',amount:20}]);expect(original.collection).toEqual([{account:'cash',debit:20}]);
   expect(await qty()).toBe(base-1);expect(await revision()).toBe(0);
   expect(await correct(sale,'cash')).toMatchObject({success:true,unchanged:true});
   expect(await correct(sale,'credit')).toMatchObject({success:false,error:'UNSUPPORTED_PAYMENT_METHOD'});
   expect(await correct(sale,'card')).toMatchObject({success:false,error:'APPROVAL_REQUIRED'});
   expect(await paymentEvidence(sale)).toEqual(original);expect(await revision()).toBe(0);
   const request=await approve(sale,'card');
   await db.query('SAVEPOINT qa_method_fault');
   try{
    await db.query(`CREATE FUNCTION private.qa_method_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_METHOD_REVISION_WRITE_FAILED'; END;$q$;
    CREATE TRIGGER qa_method_failure BEFORE UPDATE ON private.qa_payment_correction_revision FOR EACH ROW EXECUTE FUNCTION private.qa_method_failure();`);
    expect(await correct(sale,'card')).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_METHOD_REVISION_WRITE_FAILED'});
    expect(await paymentEvidence(sale)).toEqual(original);expect(await approvalStatus(request)).toBe('approved');expect(await revision()).toBe(0);expect(await qty()).toBe(base-1);
   }finally{await db.query('ROLLBACK TO SAVEPOINT qa_method_fault');await db.query('RELEASE SAVEPOINT qa_method_fault');}
   const applied=await correct(sale,'card');expect(applied,JSON.stringify(applied)).toMatchObject({success:true,old_method:'cash',payment_method:'card'});
   const updated=await paymentEvidence(sale);
   expect(updated.sale).toEqual([{total:20,paid:20,payment_method:'card'}]);expect(updated.shift).toEqual([{payment_method:'card',amount:20}]);expect(updated.collection).toEqual([{account:'bank',debit:20}]);expect(updated.journal).toBe(original.journal);
   expect(await approvalStatus(request)).toBe('consumed');expect(await revision()).toBe(1);expect(await qty()).toBe(base-1);
   expect(await correct(sale,'card')).toMatchObject({success:true,unchanged:true});
   expect(await correct(sale,'cash')).toMatchObject({success:false,error:'APPROVAL_REQUIRED'});
   expect(await paymentEvidence(sale)).toEqual(updated);expect(await revision()).toBe(1);
   const split=await pay('method-split:'+randomUUID(),'QA-METHOD-SPLIT-'+randomUUID(),true);
   expect(split).toMatchObject({success:true,split:true});
   const splitOriginal=await paymentEvidence(split.sale_id!);
   expect(await correct(split.sale_id!,'card')).toMatchObject({success:false,error:'SPLIT_PAYMENT_REQUIRES_ITEM_LEVEL_CORRECTION'});
   expect(await paymentEvidence(split.sale_id!)).toEqual(splitOriginal);expect(await revision()).toBe(1);
   expect(await qty()).toBe(base-2);expect(await history()).toEqual(closed);expect(await revision(ids.branchB)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_payment_method');await db.query('RELEASE SAVEPOINT qa_payment_method');}
  expect(await revision()).toBe(0);expect(await qty()).toBe(base);
 });
 it('actual approved correction waits before sale lock; unrelated scope independent and rollback preserves original paid evidence and approval',async ctx=>{
  if(!available)return ctx.skip();
  const base=await qty();
  await db.query('SAVEPOINT qa_method_wait_setup');
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  let writing:Promise<Result>|null=null,waiting:Promise<{ok:boolean;error?:unknown}>|null=null,started=false,released=false;
  try{
   const created=await pay('method-wait:'+randomUUID(),'QA-METHOD-WAIT-'+randomUUID());
   expect(created).toMatchObject({success:true});const sale=created.sale_id!;
   const original=await paymentEvidence(sale);const request=await approve(sale,'card');
   expect(await revision()).toBe(0);expect(await qty()).toBe(base-1);
   const dbPid=(await db.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const waiterPid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){
    for(let i=0;i<40;i++){
     const s=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
     if(s.rows[0].waiting)return true;
     await new Promise(resolve=>setTimeout(resolve,25));
    }return false;
   }
   await db.query('SAVEPOINT qa_method_wait');started=true;await db.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   writing=correct(sale,'card');void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');expect(await writing).toMatchObject({success:true,payment_method:'card'});
   expect(await approvalStatus(request)).toBe('consumed');expect(await revision()).toBe(1);
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(error=>({ok:false,error}));
   expect(await waitForLock(waiterPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_method_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});expect(await revision()).toBe(0);expect(await qty()).toBe(base-1);
   expect(await paymentEvidence(sale)).toEqual(original);expect(await approvalStatus(request)).toBe('approved');
  }finally{
   if(writing&&!waiting){await waiter.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(started&&!released)await db.query('ROLLBACK TO SAVEPOINT qa_method_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});await waiter.end();await observer.end();
   await db.query('ROLLBACK TO SAVEPOINT qa_method_wait_setup');await db.query('RELEASE SAVEPOINT qa_method_wait_setup');
  }
  expect(await revision()).toBe(0);expect(await qty()).toBe(base);
 },30000);
});
