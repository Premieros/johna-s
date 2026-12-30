/**
 * Actual canonical split direct/linked checkout, scope-first native QA only.
 * Underlying sale functions and all existing permission/stock/payment rules
 * remain unchanged. Temporary definitions and synthetic fixtures roll back.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {attachRawComponentToUnit,rawQtyForUnit} from './componentTestFixtures';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-source-first-checkout:'+branch;
type Result={success?:boolean;idempotent_replay?:boolean;sale_id?:string;invoice_number?:string;error?:string;split?:boolean};

describe.skipIf(!local)('QA actual direct and linked split checkout, never installed',()=>{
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
  // Direct split writer acquires before existing shift/order/approval
  // locks. Outer durable split wrapper acquires before its logical-operation
  // lock but does NOT touch, so delegation advances revision once.
  const directSig='public.process_sale_split(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,jsonb,text,jsonb,uuid,text,uuid,uuid,integer)';
  const directDef=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[directSig])).rows[0].definition;
  const auth="IF NOT public.user_may_access_branch(p_branch_id) THEN\n      RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH');\n    END IF;";
  const success="RETURN v_core || jsonb_build_object(\n      'split', true,";
  expect(directDef.split(auth).length).toBe(2);expect(directDef.split(success).length).toBe(2);
  expect(directDef.indexOf(auth)).toBeLessThan(directDef.indexOf(success));
  await db.query(directDef.replace(auth,auth+'\n  PERFORM private.qa_checkout_lock(p_branch_id);')
   .replace(success,"PERFORM private.qa_checkout_touch(p_branch_id);\n  "+success));
  const wrapperSig='public.process_sale_split_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,jsonb,text,jsonb,uuid,text,uuid,uuid,integer)';
  const wrapperDef=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[wrapperSig])).rows[0].definition;
  const lock="PERFORM pg_advisory_xact_lock(\n    hashtextextended('pos-sale:'||p_branch_id::text||':'||v_key,0)\n  );";
  expect(wrapperDef.split(lock).length).toBe(2);
  await db.query(wrapperDef.replace(lock,'PERFORM private.qa_checkout_lock(p_branch_id);\n  '+lock));
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function checkout(key:string,invoice:string,order:string|null=null,paid=20){
  const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
  return runAsPersist(db,ids.users.cashier,`SELECT public.process_sale_split_idempotent(
    p_client_operation_key := $1,p_invoice_number := $2,p_branch_id := $3,p_warehouse_id := $4,
    p_customer_id := NULL,p_salesperson_id := NULL,p_subtotal := 20,p_discount_amount := 0,
    p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,
    p_payments := $6::jsonb,p_status := 'completed',p_items := $5::jsonb,p_shift_id := $7,
    p_order_type := 'takeaway',p_table_id := NULL,p_order_id := $8,p_guest_count := NULL) AS r`,
    [key,invoice,ids.branchA,ids.whA,items,JSON.stringify([{payment_method:'cash',amount:5},{payment_method:'card',amount:paid-5}]),ids.shiftA,order]);
 }
 async function direct(invoice:string,order:string|null=null,paid=20){
  const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
  return runAsPersist(db,ids.users.cashier,`SELECT public.process_sale_split(
    p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
    p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,
    p_total := 20,p_payments := $4::jsonb,p_status := 'completed',p_items := $5::jsonb,
    p_shift_id := $6,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := $7,p_guest_count := NULL) AS r`,
    [invoice,ids.branchA,ids.whA,JSON.stringify([{payment_method:'cash',amount:5},{payment_method:'card',amount:paid-5}]),items,ids.shiftA,order]);
 }
 async function pay(key:string,invoice:string,order:string|null=null,paid=20){
  const result=await checkout(key,invoice,order,paid);expect(result.error).toBeUndefined();return result.rows[0].r as Result;
 }
 async function payDirect(invoice:string,order:string|null=null,paid=20){
  const result=await direct(invoice,order,paid);expect(result.error).toBeUndefined();return result.rows[0].r as Result;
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
  const collection=(await db.query(`SELECT am.semantic_key AS account,sum(jl.debit)::float8 AS debit
    FROM public.journal_entries je JOIN public.journal_entry_lines jl ON jl.journal_entry_id=je.id
    JOIN public.account_mappings am ON am.account_id=jl.account_id AND am.branch_id=je.branch_id
    WHERE je.reference_type='sale' AND je.reference_id=$1 AND am.semantic_key IN ('cash','bank') AND jl.debit>0
    GROUP BY am.semantic_key ORDER BY am.semantic_key`,[id])).rows;
  return {sale,shift,journal,payments,collection};
 }
 async function operations(key:string,invoice:string){
  return (await db.query<{sale:number;receipt:number}>(`SELECT
   (SELECT count(*)::int FROM public.sales WHERE branch_id=$1 AND invoice_number=$3) AS sale,
   (SELECT count(*)::int FROM private.pos_sale_idempotency WHERE branch_id=$1 AND operation_key=$2) AS receipt`,[ids.branchA,key,invoice])).rows[0];
 }
 it('direct split payment and outer durable split wrapper each advance once; replay remains one, old close intact',async ctx=>{
  if(!available)return ctx.skip();
  const base=await qty(),closed=await history();
  await db.query('SAVEPOINT qa_direct_success');
  try{
   const first=await payDirect('QA-DIRECT-'+randomUUID());expect(first,JSON.stringify(first)).toMatchObject({success:true});
   const initial=await paymentEvidence(first.sale_id!);
   expect(initial.sale).toEqual([{total:20,paid:20,payment_method:'split'}]);
   const tenders=[{payment_method:'card',amount:15},{payment_method:'cash',amount:5}];
   expect(initial.shift).toEqual(tenders);expect(initial.payments).toEqual(tenders);expect(initial.journal).toBe(1);expect(initial.collection).toEqual([{account:'bank',debit:15},{account:'cash',debit:5}]);
   expect(await qty()).toBe(base-1);expect(await revision()).toBe(1);
   const key='nested:'+randomUUID(),invoice='QA-NESTED-'+randomUUID();
   const second=await pay(key,invoice);expect(second,JSON.stringify(second)).toMatchObject({success:true,idempotent_replay:false});
   expect(await revision()).toBe(2);expect(await qty()).toBe(base-2);
   const nestedEvidence=await paymentEvidence(second.sale_id!);expect(nestedEvidence.sale).toEqual(initial.sale);expect(nestedEvidence.shift).toEqual(tenders);expect(nestedEvidence.payments).toEqual(tenders);expect(nestedEvidence.collection).toEqual(initial.collection);expect(nestedEvidence.journal).toBe(1);
   expect(await pay(key,'QA-RETRY-'+randomUUID())).toMatchObject({success:true,idempotent_replay:true,sale_id:second.sale_id});
   expect(await revision()).toBe(2);expect(await qty()).toBe(base-2);expect(await paymentEvidence(first.sale_id!)).toEqual(initial);expect(await paymentEvidence(second.sale_id!)).toEqual(nestedEvidence);
   await db.query("UPDATE public.shifts SET status='closed',closed_at=now() WHERE id=$1",[ids.shiftA]);
   expect(await payDirect('QA-CLOSED-'+randomUUID())).toMatchObject({success:false});
   expect(await revision()).toBe(2);expect(await qty()).toBe(base-2);expect(await history()).toEqual(closed);expect(await revision(ids.branchB)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_direct_success');await db.query('RELEASE SAVEPOINT qa_direct_success');}
  expect(await qty()).toBe(base);expect(await revision()).toBe(0);
 });
 it('actual direct linked split payment completes sent kitchen order, no second deduction; incomplete payment and repeat do not write',async ctx=>{
  if(!available)return ctx.skip();
  const base=await rawQtyForUnit(db,unit,ids.branchA,ids.whA),closed=await history();
  await db.query('SAVEPOINT qa_direct_link');
  try{
   const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
   const created=await runAsPersist(db,ids.users.cashier,"SELECT public.create_order($1,'takeaway',NULL,NULL,NULL,NULL,$2::jsonb,20,0,'amount',0,20,$3) AS r",[ids.branchA,items,ids.users.cashier]);
   expect(created.error).toBeUndefined();expect(created.rows[0].r).toMatchObject({success:true});
   const order=(created.rows[0].r as {order_id:string}).order_id;
   const sent=await runAsPersist(db,ids.users.cashier,'SELECT public.send_to_kitchen($1) AS r',[order]);
   expect(sent.error).toBeUndefined();expect(sent.rows[0].r).toMatchObject({success:true});
   const afterSend=await rawQtyForUnit(db,unit,ids.branchA,ids.whA);expect(afterSend).toBe(base-1);
   // Kitchen creation/send not guarded by this test; payment is.
   expect(await revision()).toBe(0);
   expect(await payDirect('QA-PART-'+randomUUID(),order,19)).toMatchObject({success:false});
   expect(await revision()).toBe(0);expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(afterSend);
   const paid=await payDirect('QA-LINK-'+randomUUID(),order);expect(paid,JSON.stringify(paid)).toMatchObject({success:true});
   expect((await db.query('SELECT status,payment_status FROM public.orders WHERE id=$1',[order])).rows[0]).toEqual({status:'completed',payment_status:'paid'});
   const events=(await db.query('SELECT settled_sale_id FROM public.order_kitchen_inventory_events WHERE order_id=$1',[order])).rows;
   expect(events.length).toBeGreaterThan(0);expect(events.every(e=>e.settled_sale_id===paid.sale_id)).toBe(true);
   expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(afterSend);expect(await revision()).toBe(1);
   const evidence=await paymentEvidence(paid.sale_id!);expect(evidence.shift).toEqual([{payment_method:'card',amount:15},{payment_method:'cash',amount:5}]);expect(evidence.payments).toEqual(evidence.shift);expect(evidence.collection).toEqual([{account:'bank',debit:15},{account:'cash',debit:5}]);expect(evidence.journal).toBe(1);
   expect(await payDirect('QA-REPEAT-'+randomUUID(),order)).toMatchObject({success:false});
   expect(await revision()).toBe(1);expect(await paymentEvidence(paid.sale_id!)).toEqual(evidence);expect(await history()).toEqual(closed);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_direct_link');await db.query('RELEASE SAVEPOINT qa_direct_link');}
  expect(await rawQtyForUnit(db,unit,ids.branchA,ids.whA)).toBe(base);expect(await revision()).toBe(0);
 });
 it('outer durable receipt fault rolls back direct nested touch, stock, payment and original history',async ctx=>{
  if(!available)return ctx.skip();
  const base=await qty(),closed=await history();
  await db.query('SAVEPOINT qa_direct_fault');
  try{
   const key='receipt-fault:'+randomUUID(),invoice='QA-FAULT-'+randomUUID();
   const beforeSales=(await db.query('SELECT count(*)::int AS n FROM public.sales WHERE branch_id=$1',[ids.branchA])).rows[0].n;
   const beforeTenders=(await db.query('SELECT count(*)::int AS n FROM public.sale_payments WHERE branch_id=$1',[ids.branchA])).rows[0].n;
   const beforeShift=(await db.query('SELECT count(*)::int AS n FROM public.shift_operations WHERE shift_id=$1',[ids.shiftA])).rows[0].n;
   const beforeJournal=(await db.query('SELECT count(*)::int AS n FROM public.journal_entries WHERE branch_id=$1',[ids.branchA])).rows[0].n;
   await db.query(`CREATE FUNCTION private.qa_outer_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN IF NEW.operation_key='${key}' THEN RAISE EXCEPTION 'QA_OUTER_RECEIPT_WRITE_FAILED'; END IF; RETURN NEW; END;$q$;
    CREATE TRIGGER qa_outer_receipt_failure BEFORE INSERT ON private.pos_sale_idempotency FOR EACH ROW EXECUTE FUNCTION private.qa_outer_receipt_failure();`);
   await db.query('SAVEPOINT qa_direct_request');
   const result=await checkout(key,invoice);
   await db.query('ROLLBACK TO SAVEPOINT qa_direct_request');await db.query('RELEASE SAVEPOINT qa_direct_request');
   expect(result.error).toContain('QA_OUTER_RECEIPT_WRITE_FAILED');
   expect(await operations(key,invoice)).toEqual({sale:0,receipt:0});expect(await qty()).toBe(base);expect(await revision()).toBe(0);
   expect((await db.query('SELECT count(*)::int AS n FROM public.sales WHERE branch_id=$1',[ids.branchA])).rows[0].n).toBe(beforeSales);
   expect((await db.query('SELECT count(*)::int AS n FROM public.sale_payments WHERE branch_id=$1',[ids.branchA])).rows[0].n).toBe(beforeTenders);
   expect((await db.query('SELECT count(*)::int AS n FROM public.shift_operations WHERE shift_id=$1',[ids.shiftA])).rows[0].n).toBe(beforeShift);
   expect((await db.query('SELECT count(*)::int AS n FROM public.journal_entries WHERE branch_id=$1',[ids.branchA])).rows[0].n).toBe(beforeJournal);
   expect(await history()).toEqual(closed);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_direct_fault');await db.query('RELEASE SAVEPOINT qa_direct_fault');}
 });
 it('actual direct checkout waits behind held prospective scope, unrelated branch stays independent, payment rolls back with scope',async ctx=>{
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
   writing=payDirect(invoice);void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');
   expect(await writing).toMatchObject({success:true});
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
