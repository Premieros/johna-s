/**
 * Actual normal/split idempotent checkout wrappers, scope-first native QA only.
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
const scope=(branch:string)=>'qa-source-first-checkout:'+branch;
type Result={success?:boolean;idempotent_replay?:boolean;sale_id?:string;invoice_number?:string;error?:string;split?:boolean};

describe.skipIf(!local)('QA actual normal and split checkout scope-first revisions, never installed',()=>{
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
   CREATE TABLE private.qa_checkout_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_checkout_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_checkout_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-source-first-checkout:'||p_branch::text,0));
     PERFORM 1 FROM private.qa_checkout_revision WHERE branch_id=p_branch FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_CHECKOUT_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   CREATE FUNCTION private.qa_checkout_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     UPDATE private.qa_checkout_revision SET revision=revision+1 WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_CHECKOUT_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_checkout_lock(uuid),private.qa_checkout_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_checkout_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  const specs=[
   {signature:'public.process_sale_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)',kind:'normal'},
   {signature:'public.process_sale_split_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,jsonb,text,jsonb,uuid,text,uuid,uuid,integer)',kind:'split'}
  ];
  const lock="PERFORM pg_advisory_xact_lock(\n    hashtextextended('pos-sale:'||p_branch_id::text||':'||v_key,0)\n  );";
  for(const spec of specs){
   const def=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[spec.signature])).rows[0].definition;
   const inserted="p_branch_id,v_key,'"+spec.kind+"',v_request_hash,v_sale_id,v_result,v_uid\n    );";
   expect(def.split(lock).length,spec.kind+' scope before logical operation lock').toBe(2);
   expect(def.split(inserted).length,spec.kind+' durable receipt marker').toBe(2);
   expect(def.indexOf(lock)).toBeGreaterThan(def.indexOf("'pos.payment.take'"));
   expect(def.indexOf(lock)).toBeLessThan(def.indexOf(inserted));
   await db.query(def.replace(lock,'PERFORM private.qa_checkout_lock(p_branch_id);\n  '+lock).replace(inserted,inserted+'\n    PERFORM private.qa_checkout_touch(p_branch_id);'));
  }
  // Normal refund wrapper delegates to this existing core. Acquire after
  // its existing initiation permission check and before approval-row lock.
  // The prospective guard is limited to the legitimate scoped actor; all
  // canonical approval/branch checks remain in place.
  const refundCore=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',['public._process_refund_single_core(uuid,jsonb,text)'])).rows[0].definition;
  const approval="IF NOT is_pos_admin() AND NOT can_permission('refunds.approve') THEN";
  const returned="RETURN jsonb_build_object('success', true, 'sale_id', p_sale_id,";
  expect(refundCore.split(approval).length).toBe(2);
  expect(refundCore.split(returned).length).toBe(2);
  expect(refundCore.indexOf(approval)).toBeGreaterThan(refundCore.indexOf("'sales.refund.create'"));
  await db.query(refundCore
    .replace(approval,"IF auth.uid() IS NOT NULL AND public.user_may_access_branch(v_sale.branch_id) THEN PERFORM private.qa_checkout_lock(v_sale.branch_id); END IF;\n    "+approval)
    .replace(returned,"IF v_refund_total>0 THEN PERFORM private.qa_checkout_touch(v_sale.branch_id); END IF;\n    "+returned));
  // Independent outer split settlement must acquire the same scope before
  // the existing sale row lock. Its nested core touches once; the outer
  // function's exception boundary must roll back that touch on any failure.
  await db.query(`
    CREATE FUNCTION private.qa_checkout_lock_split_refund(p_sale uuid) RETURNS void
    LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
    DECLARE b uuid;
    BEGIN
      SELECT branch_id INTO b FROM public.sales WHERE id=p_sale;
      IF b IS NOT NULL AND auth.uid() IS NOT NULL AND public.user_may_access_branch(b)
         AND (public.is_pos_admin() OR public.can_permission('sales.refund.create') OR public.can_permission('refunds.approve')) THEN
        PERFORM private.qa_checkout_lock(b);
      END IF;
    END;$q$;
    REVOKE ALL ON FUNCTION private.qa_checkout_lock_split_refund(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  const outer=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',['public.process_refund(uuid,jsonb,text)'])).rows[0].definition;
  const outerLock='SELECT id, branch_id, invoice_number\n      INTO v_sale\n    FROM public.sales\n    WHERE id = p_sale_id\n    FOR UPDATE;';
  expect(outer.split(outerLock).length).toBe(2);
  expect(outer.indexOf(outerLock)).toBeLessThan(outer.indexOf('v_result := public._process_refund_single_core'));
  await db.query(outer.replace(outerLock,'PERFORM private.qa_checkout_lock_split_refund(p_sale_id);\n    '+outerLock));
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
 async function refund(sale:string,item:string,quantity=1){
  const result=await runAsPersist(db,ids.users.cashier,'SELECT public.process_refund($1,$2::jsonb,$3) AS r',[sale,JSON.stringify([{sale_item_id:item,quantity}]),'QA normal refund']);
  expect(result.error).toBeUndefined();return result.rows[0].r as Result;
 }
 async function grantRefundInitiation(){
  // Align with the existing canonical operational lifecycle native fixture.
  // Grant only the synthetic cashier's request-initiation capability inside
  // this rolled-back test; direct refund approval must remain false.
  await db.query("UPDATE public.roles SET permissions=COALESCE(permissions,'[]'::jsonb)||'[\"sales.refund.create\"]'::jsonb WHERE role='cashier' AND NOT COALESCE(permissions,'[]'::jsonb) ? 'sales.refund.create'");
  const permissions=await runAsPersist(db,ids.users.cashier,"SELECT public.can_permission('sales.refund.create') AS initiate,public.can_permission('refunds.approve') AS approve");
  expect(permissions.error).toBeUndefined();expect(permissions.rows[0]).toEqual({initiate:true,approve:false});
 }
 async function splitRefundEvidence(sale:string){
  const tenders=(await db.query("SELECT payment_method,amount::float8 AS amount,refunded_amount::float8 AS refunded FROM public.sale_payments WHERE sale_id=$1 ORDER BY payment_method",[sale])).rows;
  const movements=(await db.query("SELECT payment_method,amount::float8 AS amount FROM public.shift_operations WHERE reference_type='refund' AND reference_id=$1 ORDER BY payment_method",[sale])).rows;
  const refundJournal=(await db.query(`SELECT am.semantic_key AS account,sum(jl.credit)::float8 AS credit
    FROM public.journal_entries je JOIN public.journal_entry_lines jl ON jl.journal_entry_id=je.id
    JOIN public.account_mappings am ON am.account_id=jl.account_id AND am.branch_id=je.branch_id
    JOIN public.sales s ON s.branch_id=je.branch_id AND s.invoice_number=je.reference_number
    WHERE s.id=$1 AND je.reference_type='refund' AND am.semantic_key IN ('cash','bank') AND jl.credit>0
    GROUP BY am.semantic_key ORDER BY am.semantic_key`,[sale])).rows;
  return {tenders,movements,refundJournal};
 }
 async function approveRefund(sale:string,item:string){
  const invoice=(await db.query<{invoice_number:string}>('SELECT invoice_number FROM public.sales WHERE id=$1',[sale])).rows[0].invoice_number;
  const req=await runAsPersist(db,ids.users.cashier,'SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) AS r',['refund','sale',sale,JSON.stringify({items:[{sale_item_id:item,quantity:1}],reason:'QA normal refund',refund_total:20,invoice_number:invoice}),'QA normal refund']);
  expect(req.error).toBeUndefined();expect(req.rows[0].r).toMatchObject({success:true});
  const id=(req.rows[0].r as {request_id:string}).request_id;
  const decision=await runAsPersist(db,ids.users.branch_manager,'SELECT public.decide_manager_approval($1,true,$2) AS r',[id,'QA normal approval']);
  expect(decision.error).toBeUndefined();expect(decision.rows[0].r).toMatchObject({success:true,status:'approved'});
  return id;
 }
 async function revision(branch=ids.branchA){
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_checkout_revision WHERE branch_id=$1',[branch])).rows[0].revision);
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
  return {sale,shift,journal,payments};
 }
 async function operations(key:string,invoice:string){
  return (await db.query<{sale:number;receipt:number}>(`SELECT
   (SELECT count(*)::int FROM public.sales WHERE branch_id=$1 AND invoice_number=$3) AS sale,
   (SELECT count(*)::int FROM private.pos_sale_idempotency WHERE branch_id=$1 AND operation_key=$2) AS receipt`,[ids.branchA,key,invoice])).rows[0];
 }
 it('actual normal and split payments persist one sale and stock issue per new operation; replay is unchanged',async ctx=>{
  if(!available)return ctx.skip();
  const base=await qty(),closed=await history();
  await db.query('SAVEPOINT qa_checkout_success');
  try{
   const k1='normal:'+randomUUID(),n1='QA-N-'+randomUUID();
   const first=await pay(k1,n1);expect(first,JSON.stringify(first)).toMatchObject({success:true,idempotent_replay:false});
   const normal=await paymentEvidence(first.sale_id!);
   expect(normal.sale).toEqual([{total:20,paid:20,payment_method:'cash'}]);expect(normal.shift).toEqual([{payment_method:'cash',amount:20}]);expect(normal.journal).toBe(1);
   expect(await qty()).toBe(base-1);expect(await revision()).toBe(1);
   expect(await pay(k1,'QA-RETRY-'+randomUUID())).toMatchObject({success:true,idempotent_replay:true,sale_id:first.sale_id,invoice_number:first.invoice_number});
   expect(await paymentEvidence(first.sale_id!)).toEqual(normal);expect(await revision()).toBe(1);expect(await qty()).toBe(base-1);
   const k2='split:'+randomUUID(),n2='QA-S-'+randomUUID();
   const second=await pay(k2,n2,true);expect(second,JSON.stringify(second)).toMatchObject({success:true,idempotent_replay:false,split:true});
   const split=await paymentEvidence(second.sale_id!);
   expect(split.sale).toEqual([{total:20,paid:20,payment_method:'split'}]);
   const tenders=[{payment_method:'card',amount:15},{payment_method:'cash',amount:5}];
   expect(split.shift).toEqual(tenders);expect(split.payments).toEqual(tenders);expect(split.journal).toBe(1);
   expect(await pay(k2,'QA-RETRY-'+randomUUID(),true)).toMatchObject({success:true,idempotent_replay:true,sale_id:second.sale_id});
   expect(await paymentEvidence(second.sale_id!)).toEqual(split);
   expect(await qty()).toBe(base-2);expect(await revision()).toBe(2);expect(await revision(ids.branchB)).toBe(0);expect(await history()).toEqual(closed);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_checkout_success');await db.query('RELEASE SAVEPOINT qa_checkout_success');}
  expect(await qty()).toBe(base);expect(await revision()).toBe(0);expect(await history()).toEqual(closed);
 });
 it('ordinary mismatched tender and a closed shift cannot create sale or advance revision',async ctx=>{
  if(!available)return ctx.skip();
  const base=await qty(),salesBefore=(await db.query('SELECT count(*)::int AS n FROM public.sales WHERE branch_id=$1',[ids.branchA])).rows[0].n;
  await db.query('SAVEPOINT qa_checkout_invalid');
  try{
   const key='bad-split:'+randomUUID(),invoice='QA-BAD-'+randomUUID();
   expect(await pay(key,invoice,true,19)).toMatchObject({success:false});
   expect(await operations(key,invoice)).toEqual({sale:0,receipt:0});expect(await qty()).toBe(base);expect(await revision()).toBe(0);
   await db.query("UPDATE public.shifts SET status='closed',closed_at=now() WHERE id=$1",[ids.shiftA]);
   const key2='closed:'+randomUUID(),invoice2='QA-CLOSED-'+randomUUID();
   expect(await pay(key2,invoice2)).toMatchObject({success:false});
   expect(await operations(key2,invoice2)).toEqual({sale:0,receipt:0});expect(await qty()).toBe(base);expect(await revision()).toBe(0);
   expect((await db.query('SELECT count(*)::int AS n FROM public.sales WHERE branch_id=$1',[ids.branchA])).rows[0].n).toBe(salesBefore);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_checkout_invalid');await db.query('RELEASE SAVEPOINT qa_checkout_invalid');}
 });
 it('revision persistence fault rolls back actual payment, stock, durable operation receipt and revision',async ctx=>{
  if(!available)return ctx.skip();
  const base=await qty(),closed=await history();
  await db.query('SAVEPOINT qa_checkout_fault');
  try{
   await db.query(`CREATE FUNCTION private.qa_checkout_revision_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_CHECKOUT_REVISION_WRITE_FAILED'; END;$q$;
    CREATE TRIGGER qa_checkout_revision_failure BEFORE UPDATE ON private.qa_checkout_revision FOR EACH ROW EXECUTE FUNCTION private.qa_checkout_revision_failure();`);
   const key='fault:'+randomUUID(),invoice='QA-FAULT-'+randomUUID();
   const prior=(await db.query("SELECT count(*)::int AS n FROM public.shift_operations WHERE shift_id=$1",[ids.shiftA])).rows[0].n;
   const journals=(await db.query("SELECT count(*)::int AS n FROM public.journal_entries WHERE branch_id=$1",[ids.branchA])).rows[0].n;
   await db.query('SAVEPOINT qa_checkout_request');
   const result=await checkout(key,invoice,true);
   await db.query('ROLLBACK TO SAVEPOINT qa_checkout_request');await db.query('RELEASE SAVEPOINT qa_checkout_request');
   expect(result.error).toContain('QA_CHECKOUT_REVISION_WRITE_FAILED');
   expect(await operations(key,invoice)).toEqual({sale:0,receipt:0});
   expect(await qty()).toBe(base);expect(await history()).toEqual(closed);expect(await revision()).toBe(0);
   expect((await db.query("SELECT count(*)::int AS n FROM public.shift_operations WHERE shift_id=$1",[ids.shiftA])).rows[0].n).toBe(prior);
   expect((await db.query("SELECT count(*)::int AS n FROM public.journal_entries WHERE branch_id=$1",[ids.branchA])).rows[0].n).toBe(journals);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_checkout_fault');await db.query('RELEASE SAVEPOINT qa_checkout_fault');}
 });
 it('ordinary approved cash refund restores exact stock and financial movement once, denied/duplicate refund do not advance',async ctx=>{
  if(!available)return ctx.skip();
  const base=await qty(),closed=await history();
  await db.query('SAVEPOINT qa_normal_refund');
  try{
   const first=await pay('refund-sale:'+randomUUID(),'QA-REFUND-'+randomUUID());
   expect(first,JSON.stringify(first)).toMatchObject({success:true,idempotent_replay:false});
   const sale=first.sale_id!;
   const item=(await db.query<{id:string}>('SELECT id FROM public.sale_items WHERE sale_id=$1',[sale])).rows[0].id;
   expect(await qty()).toBe(base-1);expect(await revision()).toBe(1);
   // Preserve actual denial when the actor has no initiation permission.
   expect(await refund(sale,item)).toMatchObject({success:false,error:'NOT_ALLOWED'});
   expect(await revision()).toBe(1);expect(await qty()).toBe(base-1);
   await grantRefundInitiation();
   expect(await refund(sale,item)).toMatchObject({success:false,error:'APPROVAL_REQUIRED'});
   expect(await revision()).toBe(1);expect(await qty()).toBe(base-1);
   const approval=await approveRefund(sale,item);
   // An ordinary downstream fault after the actual refund/approval consumption
   // must leave both the original sale and the still-approved request intact.
   await db.query('SAVEPOINT qa_refund_fault');
   try{
    await db.query(`CREATE FUNCTION private.qa_refund_revision_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
     BEGIN RAISE EXCEPTION 'QA_REFUND_REVISION_WRITE_FAILED'; END;$q$;
     CREATE TRIGGER qa_refund_revision_failure BEFORE UPDATE ON private.qa_checkout_revision FOR EACH ROW EXECUTE FUNCTION private.qa_refund_revision_failure();`);
    expect(await refund(sale,item)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_REFUND_REVISION_WRITE_FAILED'});
    expect(await revision()).toBe(1);expect(await qty()).toBe(base-1);
    expect((await db.query('SELECT status FROM public.approval_requests WHERE id=$1',[approval])).rows[0].status).toBe('approved');
    expect((await db.query('SELECT refunded_quantity::float8 AS qty FROM public.sale_items WHERE id=$1',[item])).rows[0].qty).toBe(0);
   }finally{await db.query('ROLLBACK TO SAVEPOINT qa_refund_fault');await db.query('RELEASE SAVEPOINT qa_refund_fault');}
   const returned=await refund(sale,item);
   expect(returned,JSON.stringify(returned)).toMatchObject({success:true,refunded_amount:20,fully_refunded:true});
   expect((await db.query('SELECT status FROM public.approval_requests WHERE id=$1',[approval])).rows[0].status).toBe('consumed');
   expect((await db.query('SELECT status,refunded_amount::float8 AS amount FROM public.sales WHERE id=$1',[sale])).rows[0]).toEqual({status:'returned',amount:20});
   expect((await db.query("SELECT payment_method,amount::float8 AS amount FROM public.shift_operations WHERE reference_type='refund' AND reference_id=$1 ORDER BY id",[sale])).rows).toEqual([{payment_method:'cash',amount:20}]);
   expect(await qty()).toBe(base);expect(await revision()).toBe(2);
   const replay=await refund(sale,item);expect(replay).toMatchObject({success:false,error:'ALREADY_RETURNED'});
   expect(await revision()).toBe(2);expect(await qty()).toBe(base);expect(await history()).toEqual(closed);expect(await revision(ids.branchB)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_normal_refund');await db.query('RELEASE SAVEPOINT qa_normal_refund');}
  expect(await qty()).toBe(base);expect(await revision()).toBe(0);
 });
 it('actual split refund settles both original tenders and restores stock once; outer settlement failure rolls back nested refund and revision',async ctx=>{
  if(!available)return ctx.skip();
  const base=await qty(),closed=await history();
  await db.query('SAVEPOINT qa_split_refund');
  try{
   const first=await pay('split-return:'+randomUUID(),'QA-SPLIT-REFUND-'+randomUUID(),true);
   expect(first,JSON.stringify(first)).toMatchObject({success:true,split:true,idempotent_replay:false});
   const sale=first.sale_id!;
   const item=(await db.query<{id:string}>('SELECT id FROM public.sale_items WHERE sale_id=$1',[sale])).rows[0].id;
   const original=await splitRefundEvidence(sale);
   expect(original).toEqual({tenders:[{payment_method:'card',amount:15,refunded:0},{payment_method:'cash',amount:5,refunded:0}],movements:[],refundJournal:[]});
   expect(await qty()).toBe(base-1);expect(await revision()).toBe(1);
   await grantRefundInitiation();
   expect(await refund(sale,item)).toMatchObject({success:false,error:'APPROVAL_REQUIRED'});
   const approval=await approveRefund(sale,item);
   await db.query('SAVEPOINT qa_split_outer_fault');
   try{
    // Inject a synthetic ordinary allocation persistence error only after
    // the nested refund core has completed: the outer transaction must undo it.
    await db.query(`CREATE FUNCTION private.qa_split_tender_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
     BEGIN IF NEW.sale_id='${sale}'::uuid AND NEW.refunded_amount>OLD.refunded_amount THEN RAISE EXCEPTION 'QA_SPLIT_TENDER_WRITE_FAILED'; END IF; RETURN NEW; END;$q$;
     CREATE TRIGGER qa_split_tender_failure BEFORE UPDATE OF refunded_amount ON public.sale_payments FOR EACH ROW EXECUTE FUNCTION private.qa_split_tender_failure();`);
    const failed=await refund(sale,item);
    expect(failed,JSON.stringify(failed)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_SPLIT_TENDER_WRITE_FAILED'});
    expect(await splitRefundEvidence(sale)).toEqual(original);
    expect(await qty()).toBe(base-1);expect(await revision()).toBe(1);
    expect((await db.query('SELECT status FROM public.approval_requests WHERE id=$1',[approval])).rows[0].status).toBe('approved');
    expect((await db.query('SELECT refunded_quantity::float8 AS qty FROM public.sale_items WHERE id=$1',[item])).rows[0].qty).toBe(0);
   }finally{await db.query('ROLLBACK TO SAVEPOINT qa_split_outer_fault');await db.query('RELEASE SAVEPOINT qa_split_outer_fault');}
   const returned=await refund(sale,item);
   expect(returned,JSON.stringify(returned)).toMatchObject({success:true,split_refund:true,refunded_amount:20,fully_refunded:true});
   const settled=await splitRefundEvidence(sale);
   expect(settled).toEqual({tenders:[{payment_method:'card',amount:15,refunded:15},{payment_method:'cash',amount:5,refunded:5}],
    movements:[{payment_method:'card',amount:15},{payment_method:'cash',amount:5}],
    refundJournal:[{account:'bank',credit:15},{account:'cash',credit:5}]});
   expect((await db.query('SELECT status FROM public.approval_requests WHERE id=$1',[approval])).rows[0].status).toBe('consumed');
   expect(await qty()).toBe(base);expect(await revision()).toBe(2);expect(await history()).toEqual(closed);
   expect(await refund(sale,item)).toMatchObject({success:false,error:'ALREADY_RETURNED'});
   expect(await splitRefundEvidence(sale)).toEqual(settled);expect(await revision()).toBe(2);expect(await revision(ids.branchB)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_split_refund');await db.query('RELEASE SAVEPOINT qa_split_refund');}
  expect(await qty()).toBe(base);expect(await revision()).toBe(0);
 });
 for(const split of [false,true]) it('actual '+(split?'split':'normal')+' refund waits on the same checkout scope and rolls back with stock',async ctx=>{
  if(!available)return ctx.skip();
  const base=await qty();
  await db.query('SAVEPOINT qa_refund_wait_setup');
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  let refunding:Promise<Result>|null=null,waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false,requestStarted=false;
  try{
   // Existing ordinary non-wrapper entrypoint supplies the synthetic sale
   // without acquiring the prospective wrapper scope before this refund.
   const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
   const directFn=split?'process_sale_split':'process_sale';
   const directTender=split?'p_payments := $6::jsonb':"p_paid_amount := 20,p_payment_method := 'cash'";
   const directArgs:unknown[]=['QA-REFUND-WAIT-'+randomUUID(),ids.branchA,ids.whA,items,ids.shiftA];
   if(split)directArgs.push(JSON.stringify([{payment_method:'cash',amount:5},{payment_method:'card',amount:15}]));
   const created=await runAsPersist(db,ids.users.cashier,`SELECT public.${directFn}(
    p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
    p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,
    p_total := 20,${directTender},p_status := 'completed',p_items := $4::jsonb,
    p_shift_id := $5,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) AS r`,
    directArgs);
   expect(created.error).toBeUndefined();expect(created.rows[0].r).toMatchObject({success:true});
   const sale=(created.rows[0].r as Result).sale_id!;
   const item=(await db.query<{id:string}>('SELECT id FROM public.sale_items WHERE sale_id=$1',[sale])).rows[0].id;
   await grantRefundInitiation();
   const approval=await approveRefund(sale,item);
   expect(await revision()).toBe(0);expect(await qty()).toBe(base-1);
   const originalSplit=split?await splitRefundEvidence(sale):null;
   const dbPid=(await db.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const waiterPid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){
    for(let i=0;i<40;i++){
     const state=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
     if(state.rows[0].waiting)return true;
     await new Promise(resolve=>setTimeout(resolve,25));
    }return false;
   }
   await db.query('SAVEPOINT qa_refund_wait');requestStarted=true;await db.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   refunding=refund(sale,item);void refunding.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');
   expect(await refunding).toMatchObject({success:true,refunded_amount:20});expect(await revision()).toBe(1);expect(await qty()).toBe(base);
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(error=>({ok:false,error}));
   expect(await waitForLock(waiterPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_refund_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});
   expect(await revision()).toBe(0);expect(await qty()).toBe(base-1);
   if(split)expect(await splitRefundEvidence(sale)).toEqual(originalSplit);
   expect((await db.query('SELECT status FROM public.approval_requests WHERE id=$1',[approval])).rows[0].status).toBe('approved');
  }finally{
   if(refunding&&!waiting){await waiter.query('ROLLBACK').catch(()=>{});await refunding.catch(()=>{});}
   if(requestStarted&&!released)await db.query('ROLLBACK TO SAVEPOINT qa_refund_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});await waiter.end();await observer.end();
   await db.query('ROLLBACK TO SAVEPOINT qa_refund_wait_setup');await db.query('RELEASE SAVEPOINT qa_refund_wait_setup');
  }
  expect(await qty()).toBe(base);expect(await revision()).toBe(0);
 },30000);
 it('actual checkout waits behind held prospective scope, unrelated branch stays independent, payment rolls back with scope',async ctx=>{
  if(!available)return ctx.skip();
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  const dbPid=(await db.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const waiterPid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const base=await qty();const key='wait:'+randomUUID(),invoice='QA-WAIT-'+randomUUID();
  async function waitForLock(pid:number){
   for(let i=0;i<40;i++){
    const state=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
    if(state.rows[0].waiting)return true;
    await new Promise(resolve=>setTimeout(resolve,25));
   }return false;
  }
  await db.query('SAVEPOINT qa_checkout_wait');await db.query("SET LOCAL lock_timeout='5s'");
  await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
  let writing:Promise<Result>|null=null,waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false;
  try{
   await waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   writing=pay(key,invoice);void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');
   expect(await writing).toMatchObject({success:true,idempotent_replay:false});
   expect(await revision()).toBe(1);expect(await qty()).toBe(base-1);
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(error=>({ok:false,error}));
   expect(await waitForLock(waiterPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_checkout_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});
   expect(await revision()).toBe(0);expect(await qty()).toBe(base);expect(await operations(key,invoice)).toEqual({sale:0,receipt:0});
  }finally{
   if(writing&&!waiting){await waiter.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_checkout_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});await db.query('RELEASE SAVEPOINT qa_checkout_wait').catch(()=>{});
   await waiter.end();await observer.end();
  }
 },30000);
});
