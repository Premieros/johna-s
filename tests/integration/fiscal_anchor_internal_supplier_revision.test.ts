/**
 * QA only: canonical supplier settlement and allocation source revision.
 * All overlays/fixtures use an owned local integration transaction and rollback.
 * No live payment, journal rewrite, production migration or period close.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-internal-supplier-anchor:'+branch;
const marker="v_number := (public.next_document_number('supplier_payment')->>'number')::text;";
type Result={success?:boolean;error?:string;payment_id?:string;treasury_transaction_id?:string;unapplied?:number};

describe.skipIf(!local)('QA real canonical supplier settlement revision, never installed',()=>{
 let db:pg.Client,ids:RlsIds,available=false,sibling='',cashA='',cashC='',main='',supplier='';
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);
  if(!available)return;
  supplier=randomUUID();
  await db.query('INSERT INTO public.suppliers(id,name,branch_id) VALUES($1,$2,$3)',[supplier,'QA supplier '+supplier,ids.branchA]);
  const org=(await db.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  sibling=(await db.query<{id:string}>('INSERT INTO public.branches(name,organization_id) VALUES($1,$2) RETURNING id',['QA supplier same org '+randomUUID(),org])).rows[0].id;
  await db.query('SELECT public.seed_account_mappings($1)',[sibling]);
  await db.query('SELECT public.seed_treasury_accounts($1)',[sibling]);
  const branchCash=async(branch:string)=>(await db.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[branch])).rows[0].id;
  cashA=await branchCash(ids.branchA);cashC=await branchCash(sibling);
  main=(await db.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE organization_id=$1 AND scope='organization' AND kind='main_cash' AND is_active LIMIT 1",[org])).rows[0].id;
  // Existing supported synthetic funding only. No opening amount is invented for
  // real business data. Both organizations and all records are rolled back.
  const funding=[[ids.branchA,cashA,300],[ids.branchA,ids.treasuryBankA,200],[ids.branchA,main,100],[sibling,cashC,200]] as const;
  for(const [branch,account,amount] of funding){
   const r=await runAsPersist(db,ids.users.super_admin,'SELECT public.process_treasury_deposit($1,$2,$3,$4) AS result',[branch,account,amount,'QA supplier funding']);
   expect(r.error).toBeUndefined();expect(r.rows[0].result).toMatchObject({success:true});
  }
  await db.query(`
   CREATE TABLE private.qa_supplier_anchor_revision(
     branch_id uuid PRIMARY KEY REFERENCES public.branches(id),
     fiscal_revision bigint NOT NULL DEFAULT 0 CHECK(fiscal_revision>=0),
     cash_revision bigint NOT NULL DEFAULT 0 CHECK(cash_revision>=0)
   );
   REVOKE ALL ON TABLE private.qa_supplier_anchor_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_supplier_anchor_touch(p_debt_branch uuid,p_funding_branch uuid,p_source uuid)
   RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   DECLARE target uuid; actual_branch_cash boolean;
   BEGIN
     SELECT EXISTS(SELECT 1 FROM public.treasury_accounts a WHERE a.id=p_source
      AND a.branch_id=p_funding_branch AND a.scope='branch' AND a.kind='branch_cash' AND a.account_type='cash' AND a.is_active)
     INTO actual_branch_cash;
     FOR target IN SELECT DISTINCT x FROM unnest(ARRAY[p_debt_branch,p_funding_branch]) AS t(x) ORDER BY x LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended('qa-internal-supplier-anchor:'||target::text,0));
      UPDATE private.qa_supplier_anchor_revision
      SET fiscal_revision=fiscal_revision+1,
          cash_revision=cash_revision+CASE WHEN target=p_funding_branch AND actual_branch_cash THEN 1 ELSE 0 END
      WHERE branch_id=target;
      IF NOT FOUND THEN RAISE EXCEPTION 'QA_SUPPLIER_SCOPE_NOT_INITIALIZED'; END IF;
     END LOOP;
   END; $q$;
   REVOKE ALL ON FUNCTION private.qa_supplier_anchor_touch(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_supplier_anchor_revision(branch_id) VALUES($1),($2),($3)',[ids.branchA,sibling,ids.branchB]);
  const original=(await db.query<{definition:string}>("SELECT pg_get_functiondef('public.pay_supplier_from_treasury(uuid,uuid,numeric,uuid,uuid,text)'::regprocedure) AS definition")).rows[0].definition;
  expect(original.split(marker).length).toBe(2);
  expect(original.indexOf('PAYMENT_EXCEEDS_INVOICE')).toBeGreaterThan(-1);
  expect(original.indexOf('PAYMENT_EXCEEDS_INVOICE')).toBeLessThan(original.indexOf(marker));
  // Prior validation/funding/purchase locks remain exactly canonical. This
  // late marker is only a feasibility experiment, not final scope-first order.
  await db.query(original.replace(marker,'PERFORM private.qa_supplier_anchor_touch(p_branch_id,v_source.branch_id,v_source.id);\n  '+marker));
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function revisions(){
  const r=await db.query<{branch_id:string;fiscal_revision:string;cash_revision:string}>('SELECT branch_id,fiscal_revision,cash_revision FROM private.qa_supplier_anchor_revision');
  const m=new Map(r.rows.map(x=>[x.branch_id,[Number(x.fiscal_revision),Number(x.cash_revision)]]));
  return [m.get(ids.branchA),m.get(sibling),m.get(ids.branchB)];
 }
 async function purchase(amount:number){
  const id=randomUUID();
  await db.query(`INSERT INTO public.purchases(id,invoice_number,supplier_id,branch_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,returned_amount)
   VALUES($1,$2,$3,$4,$5,0,0,$5,0,'credit','completed',0)`,[id,'QA-PURCHASE-'+id,supplier,ids.branchA,amount]);
  return id;
 }
 async function paid(id:string){
  return Number((await db.query<{paid_amount:string}>('SELECT paid_amount FROM public.purchases WHERE id=$1',[id])).rows[0].paid_amount);
 }
 async function invoke(amount:number,source:string,purchaseId:string|null,notes='QA supplier settlement'){
  const r=await runAsPersist(db,ids.users.super_admin,'SELECT public.pay_supplier_from_treasury($1,$2,$3,$4,$5,$6) AS result',[supplier,ids.branchA,amount,source,purchaseId,notes]);
  expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 async function linked(r:Result,amount:number,source:string,method:string){
  expect(r).toMatchObject({success:true,unapplied:0});
  expect(r.payment_id&&r.treasury_transaction_id).toBeTruthy();
  const data=(await db.query<{amount:string;payment_method:string;from_account_id:string;movement_amount:string;reference_id:string;allocated:string}>(`
   SELECT p.amount,p.payment_method,t.from_account_id,t.amount AS movement_amount,t.reference_id,
          public._supplier_payment_net_allocated(p.id)::text AS allocated
   FROM public.supplier_payments p JOIN public.treasury_transactions t ON t.id=p.treasury_transaction_id
   WHERE p.id=$1 AND t.id=$2`,[r.payment_id,r.treasury_transaction_id])).rows[0];
  expect(data).toMatchObject({payment_method:method,from_account_id:source,reference_id:r.payment_id});
  expect(Number(data.amount)).toBe(amount);expect(Number(data.movement_amount)).toBe(amount);expect(Number(data.allocated)).toBe(amount);
 }
 async function closeDigest(){
  return (await db.query<{digest:string}>("SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) AS digest FROM public.daily_closes x WHERE branch_id=ANY($1::uuid[])",[[ids.branchA,sibling,ids.branchB]])).rows[0].digest;
 }
 it('one actual linked settlement per funding source; branch cash differs from bank/main and another funding branch',async ctx=>{
  if(!available)return ctx.skip();
  const closed=await closeDigest();
  await db.query('SAVEPOINT qa_supplier_selected');
  try{
   const p=await purchase(100);
   await linked(await invoke(30,cashA,p),30,cashA,'cash');
   expect(await paid(p)).toBe(30);expect(await revisions()).toEqual([[1,1],[0,0],[0,0]]);
   await linked(await invoke(20,ids.treasuryBankA,p),20,ids.treasuryBankA,'transfer');
   expect(await paid(p)).toBe(50);expect(await revisions()).toEqual([[2,1],[0,0],[0,0]]);
   await linked(await invoke(10,main,p),10,main,'cash');
   expect(await paid(p)).toBe(60);expect(await revisions()).toEqual([[3,1],[0,0],[0,0]]);
   await linked(await invoke(15,cashC,p),15,cashC,'cash');
   expect(await paid(p)).toBe(75);expect(await revisions()).toEqual([[4,1],[1,1],[0,0]]);
   expect(await invoke(26,cashA,p)).toMatchObject({success:false,error:'PAYMENT_EXCEEDS_INVOICE'});
   expect(await paid(p)).toBe(75);expect(await revisions()).toEqual([[4,1],[1,1],[0,0]]);
   expect(await closeDigest()).toBe(closed);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_supplier_selected');await db.query('RELEASE SAVEPOINT qa_supplier_selected');}
  expect(await revisions()).toEqual([[0,0],[0,0],[0,0]]);expect(await closeDigest()).toBe(closed);
 });
 it('one aggregate settlement allocates across invoices without another cash withdrawal or revision',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_supplier_aggregate');
  try{
   const p1=await purchase(50),p2=await purchase(50);
   const r=await invoke(75,cashA,null);
   await linked(r,75,cashA,'cash');
   const amounts=[await paid(p1),await paid(p2)].sort((a,b)=>a-b);
   expect(amounts).toEqual([25,50]);expect(await revisions()).toEqual([[1,1],[0,0],[0,0]]);
   const count=(await db.query<{n:number}>("SELECT count(*)::int AS n FROM public.treasury_transactions WHERE reference_type='supplier_payment' AND reference_id=$1",[r.payment_id])).rows[0].n;
   expect(count).toBe(1);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_supplier_aggregate');await db.query('RELEASE SAVEPOINT qa_supplier_aggregate');}
  expect(await revisions()).toEqual([[0,0],[0,0],[0,0]]);
 });
 it('ordinary downstream funding failure rolls back allocation, payment and both revisions',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_supplier_failure');
  try{
   const p=await purchase(100);
   await db.query(`
    CREATE FUNCTION private.qa_supplier_anchor_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN IF NEW.notes='QA supplier injected failure' THEN RAISE EXCEPTION 'QA_SUPPLIER_WRITE_FAILURE'; END IF; RETURN NEW; END; $q$;
    CREATE TRIGGER qa_supplier_anchor_failure BEFORE INSERT ON public.treasury_transactions FOR EACH ROW EXECUTE FUNCTION private.qa_supplier_anchor_failure();
   `);
   expect(await invoke(20,cashC,p,'QA supplier injected failure')).toMatchObject({success:false,error:'TRANSACTION_FAILED'});
   expect(await paid(p)).toBe(0);expect(await revisions()).toEqual([[0,0],[0,0],[0,0]]);
   expect((await db.query<{n:number}>("SELECT count(*)::int AS n FROM public.supplier_payments WHERE branch_id=$1 AND notes='QA supplier injected failure'",[ids.branchA])).rows[0].n).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_supplier_failure');await db.query('RELEASE SAVEPOINT qa_supplier_failure');}
 });
 it('actual cross-branch funding holds both prospective scopes, independent branch proceeds, rollback preserves debt',async ctx=>{
  if(!available)return ctx.skip();
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  const p=await purchase(100);
  await db.query('SAVEPOINT qa_supplier_wait');await waiter.query('BEGIN');
  let waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false;
  try{
   await waiter.query("SET LOCAL lock_timeout='5s'");
   const pid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const r=await invoke(20,cashC,p);await linked(r,20,cashC,'cash');
   expect(await revisions()).toEqual([[1,0],[1,1],[0,0]]);expect(await paid(p)).toBe(20);
   for(const branch of [ids.branchA,sibling]){
    expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(branch)])).rows[0].available).toBe(false);
   }
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(sibling)])
    .then(()=>({ok:true})).catch(error=>({ok:false,error}));
   let blocked=false;
   for(let i=0;i<40;i++){
    const state=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
    if(state.rows[0].waiting){blocked=true;break;}
    await new Promise(resolve=>setTimeout(resolve,25));
   }
   expect(blocked).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_supplier_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});expect(await paid(p)).toBe(0);
   expect(await revisions()).toEqual([[0,0],[0,0],[0,0]]);
   expect((await db.query<{n:number}>('SELECT count(*)::int AS n FROM public.supplier_payments WHERE id=$1',[r.payment_id])).rows[0].n).toBe(0);
  }finally{
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_supplier_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});
   await db.query('RELEASE SAVEPOINT qa_supplier_wait').catch(()=>{});
   await waiter.end();await observer.end();
  }
 },30000);
});
