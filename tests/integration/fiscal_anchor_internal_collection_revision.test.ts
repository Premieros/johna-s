/**
 * QA only: internal revision touch for real canonical customer/employee
 * collection. No new endpoint, production migration, actual owner close,
 * historical rewrite, or live financial record. All overlays roll back.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-internal-collection-anchor:'+branch;
const marker="v_number := (public.next_document_number('payment')->>'number')::text;";
type Result={success?:boolean;error?:string;payment_id?:string;open_before?:number;open_after?:number;unapplied?:number};

describe.skipIf(!local)('QA canonical collection revenue/debt revision, never installed',()=>{
 let db:pg.Client,ids:RlsIds,available=false;
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);
  if(!available)return;
  await db.query(`UPDATE public.roles SET permissions=permissions||'["accounts.view","sales.payment.receive"]'::jsonb WHERE role='branch_manager'`);
  await db.query("UPDATE public.customers SET customer_type='employee' WHERE id=$1",[ids.custA]);
  await db.query(`
   CREATE TABLE private.qa_collection_anchor_revision(
     branch_id uuid PRIMARY KEY REFERENCES public.branches(id),
     fiscal_revision bigint NOT NULL DEFAULT 0 CHECK(fiscal_revision>=0),
     cash_revision bigint NOT NULL DEFAULT 0 CHECK(cash_revision>=0)
   );
   REVOKE ALL ON TABLE private.qa_collection_anchor_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_collection_anchor_touch(p_branch uuid,p_cash boolean)
   RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-internal-collection-anchor:'||p_branch::text,0));
     UPDATE private.qa_collection_anchor_revision
     SET fiscal_revision=fiscal_revision+1,cash_revision=cash_revision+CASE WHEN p_cash THEN 1 ELSE 0 END
     WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_COLLECTION_SCOPE_NOT_INITIALIZED'; END IF;
   END; $q$;
   REVOKE ALL ON FUNCTION private.qa_collection_anchor_touch(uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_collection_anchor_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  const signatures=['public.receive_payment(uuid,uuid,numeric,text,uuid,text)','public.receive_employee_receivable_payment(uuid,uuid,numeric,text,text)'];
  for(const signature of signatures){
   const original=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[signature])).rows[0].definition;
   expect(original.split(marker).length,signature).toBe(2);
   expect(original).toContain("CASE WHEN COALESCE(p_payment_method, 'cash') = 'cash' THEN 'cash' ELSE 'bank' END");
   if(signature.startsWith('public.receive_payment(')){
    expect(original.indexOf('RETURN public.receive_employee_receivable_payment(')).toBeGreaterThan(-1);
    expect(original.indexOf('RETURN public.receive_employee_receivable_payment(')).toBeLessThan(original.indexOf(marker));
   }
   // Exact existing classification. Delegated aggregate collection returns
   // before this marker, so only its leaf writer should touch the revision.
   // The eventual production scope-first guard must recheck open debt under
   // its lock; this late QA insertion is deliberately not a final lock order.
   await db.query(original.replace(marker,"PERFORM private.qa_collection_anchor_touch(p_branch_id,COALESCE(p_payment_method,'cash')='cash');\n    "+marker));
  }
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function revisions(branch=ids.branchA){
  const row=(await db.query<{fiscal_revision:string;cash_revision:string}>('SELECT fiscal_revision,cash_revision FROM private.qa_collection_anchor_revision WHERE branch_id=$1',[branch])).rows[0];
  return [Number(row.fiscal_revision),Number(row.cash_revision)];
 }
 async function invoice(amount=100){
  const id=randomUUID();
  await db.query(`INSERT INTO public.sales(id,invoice_number,customer_id,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,refunded_amount,payment_method,status)
   VALUES($1,$2,$3,$4,$5,$6,0,0,$6,0,0,'credit','completed')`,[id,'QA-COLLECT-'+id,ids.custA,ids.branchA,ids.whA,amount]);
  return id;
 }
 async function historical(amount=125){
  const id=randomUUID();
  await db.query(`INSERT INTO public.employee_receivable_entries(id,branch_id,customer_id,occurred_at,reference_number,entry_type,amount,notes)
   VALUES($1,$2,$3,now()-interval '40 days',$4,'opening_balance',$5,'QA collection fixture')`,[id,ids.branchA,ids.custA,'QA-HIST-'+id,amount]);
  return id;
 }
 async function invoke(amount:number,method:string,sale:string|null,notes='QA collection'){
  const r=await runAsPersist(db,ids.users.branch_manager,'SELECT public.receive_payment($1,$2,$3,$4,$5,$6) AS result',[ids.custA,ids.branchA,amount,method,sale,notes]);
  expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 async function directEmployee(amount:number,method:string){
  const r=await runAsPersist(db,ids.users.branch_manager,'SELECT public.receive_employee_receivable_payment($1,$2,$3,$4,$5) AS result',[ids.custA,ids.branchA,amount,method,'QA direct employee']);
  expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 async function paid(id:string){
  return Number((await db.query<{paid_amount:string}>('SELECT paid_amount FROM public.sales WHERE id=$1',[id])).rows[0].paid_amount);
 }
 async function settled(id:string){
  return Number((await db.query<{settled_amount:string}>('SELECT settled_amount FROM public.employee_receivable_entries WHERE id=$1',[id])).rows[0].settled_amount);
 }
 async function receipt(id:string){
  return (await db.query<{amount:string;payment_method:string}>('SELECT amount,payment_method FROM public.customer_payments WHERE id=$1',[id])).rows[0];
 }
 async function closeDigest(){
  return (await db.query<{digest:string}>("SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) AS digest FROM public.daily_closes x WHERE branch_id=$1",[ids.branchA])).rows[0].digest;
 }
 it('explicit invoice cash and card collections revise only the committed source; refused overcollection does not',async ctx=>{
  if(!available)return ctx.skip();
  const closed=await closeDigest();
  await db.query('SAVEPOINT qa_collection_selected');
  try{
   const sale=await invoice();
   const cash=await invoke(25,'cash',sale);
   expect(cash).toMatchObject({success:true,unapplied:0});
   expect(Number((await receipt(cash.payment_id!)).amount)).toBe(25);
   expect((await receipt(cash.payment_id!)).payment_method).toBe('cash');
   expect(await paid(sale)).toBe(25);expect(await revisions()).toEqual([1,1]);
   const card=await invoke(20,'card',sale);
   expect(card).toMatchObject({success:true,unapplied:0});
   expect((await receipt(card.payment_id!)).payment_method).toBe('card');
   expect(await paid(sale)).toBe(45);expect(await revisions()).toEqual([2,1]);
   expect(await invoke(56,'cash',sale)).toMatchObject({success:false,error:'PAYMENT_EXCEEDS_INVOICE'});
   expect(await paid(sale)).toBe(45);expect(await revisions()).toEqual([2,1]);
   expect(await revisions(ids.branchB)).toEqual([0,0]);expect(await closeDigest()).toBe(closed);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_collection_selected');await db.query('RELEASE SAVEPOINT qa_collection_selected');}
  expect(await revisions()).toEqual([0,0]);expect(await closeDigest()).toBe(closed);
 });
 it('aggregate employee delegation touches the revision once, historical and invoice debt allocate once, direct card stays distinct',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_collection_employee');
  try{
   const old=await historical(),sale=await invoice(75);
   const delegated=await invoke(150,'cash',null);
   expect(delegated).toMatchObject({success:true,open_before:200,open_after:50,unapplied:0});
   expect(await settled(old)).toBe(125);expect(await paid(sale)).toBe(25);
   expect(await revisions()).toEqual([1,1]);expect((await receipt(delegated.payment_id!)).payment_method).toBe('cash');
   const direct=await directEmployee(10,'card');
   expect(direct).toMatchObject({success:true,open_before:50,open_after:40,unapplied:0});
   expect(await settled(old)).toBe(125);expect(await paid(sale)).toBe(35);
   expect(await revisions()).toEqual([2,1]);expect((await receipt(direct.payment_id!)).payment_method).toBe('card');
   expect(await invoke(41,'cash',null)).toMatchObject({success:false,error:'PAYMENT_EXCEEDS_AR'});
   expect(await revisions()).toEqual([2,1]);expect(await paid(sale)).toBe(35);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_collection_employee');await db.query('RELEASE SAVEPOINT qa_collection_employee');}
  expect(await revisions()).toEqual([0,0]);
 });
 it('ordinary downstream payment failure restores exact receivable and revision together',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_collection_failure');
  try{
   const sale=await invoice(),old=await historical();
   await db.query(`
    CREATE FUNCTION private.qa_collection_anchor_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN IF NEW.notes='QA injected collection failure' THEN RAISE EXCEPTION 'QA_COLLECTION_WRITE_FAILURE'; END IF; RETURN NEW; END; $q$;
    CREATE TRIGGER qa_collection_anchor_failure BEFORE INSERT ON public.customer_payments FOR EACH ROW EXECUTE FUNCTION private.qa_collection_anchor_failure();
   `);
   for(const target of [sale,null]){
    expect(await invoke(20,'cash',target,'QA injected collection failure')).toMatchObject({success:false,error:'TRANSACTION_FAILED'});
    expect(await paid(sale)).toBe(0);expect(await settled(old)).toBe(0);expect(await revisions()).toEqual([0,0]);
   }
   expect((await db.query<{n:number}>("SELECT count(*)::int AS n FROM public.customer_payments WHERE branch_id=$1 AND notes='QA injected collection failure'",[ids.branchA])).rows[0].n).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_collection_failure');await db.query('RELEASE SAVEPOINT qa_collection_failure');}
 });
 it('actual collection acquires the prospective scope internally; native wait and rollback retain original invoice',async ctx=>{
  if(!available)return ctx.skip();
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  // Keep the original invoice outside the operation savepoint so rollback
  // proves payment didn't silently change its existing source.
  const sale=await invoice();
  await db.query('SAVEPOINT qa_collection_wait');await waiter.query('BEGIN');
  let waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false;
  try{
   await waiter.query("SET LOCAL lock_timeout='5s'");
   const pid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const payment=await invoke(25,'cash',sale);
   expect(payment.success).toBe(true);expect(await paid(sale)).toBe(25);expect(await revisions()).toEqual([1,1]);
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)])
    .then(()=>({ok:true})).catch(error=>({ok:false,error}));
   let blocked=false;
   for(let i=0;i<40;i++){
    const state=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
    if(state.rows[0].waiting){blocked=true;break;}
    await new Promise(resolve=>setTimeout(resolve,25));
   }
   expect(blocked).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_collection_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});
   expect(await revisions()).toEqual([0,0]);expect(await paid(sale)).toBe(0);expect(await receipt(payment.payment_id!)).toBeUndefined();
  }finally{
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_collection_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});
   await db.query('RELEASE SAVEPOINT qa_collection_wait').catch(()=>{});
   await waiter.end();await observer.end();
  }
 },30000);
});
