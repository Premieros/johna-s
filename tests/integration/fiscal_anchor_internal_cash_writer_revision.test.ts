/**
 * QA only: transactionally overlay two installed canonical writers to prove
 * the prospective cash-anchor revision call is internal and atomic.
 * No migration, production invocation, new endpoint, actual anchor or closure.
 * Every function overlay, fixture row and helper is rolled back on owned local DB.
 */
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const marker="v_number := (public.next_document_number('treasury')->>'number')::text;";
const scope=(branch:string)=>'qa-internal-cash-anchor:'+branch;
type Result={success?:boolean;ok?:boolean;error?:string;transaction_id?:string};

describe.skipIf(!local)('QA internal canonical cash writer revision, never installed',()=>{
 let db:pg.Client,ids:RlsIds,available=false,cashA='';
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);
  if(!available)return;
  cashA=(await db.query<{id:string}>(`SELECT id FROM public.treasury_accounts
   WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active
   ORDER BY is_primary DESC,created_at LIMIT 1`,[ids.branchA])).rows[0].id;
  await db.query(`
   CREATE TABLE private.qa_internal_cash_anchor_revision(
    branch_id uuid PRIMARY KEY REFERENCES public.branches(id),
    revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0)
   );
   REVOKE ALL ON TABLE private.qa_internal_cash_anchor_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_internal_cash_anchor_touch(p_branch uuid,p_account uuid)
   RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     -- Existing canonical writer has already validated access and amount.
     -- Exact branch cash only; bank/card remain independent.
     IF NOT EXISTS(SELECT 1 FROM public.treasury_accounts a WHERE a.id=p_account
        AND a.branch_id=p_branch AND a.scope='branch' AND a.kind='branch_cash' AND a.account_type='cash' AND a.is_active)
     THEN RETURN; END IF;
     -- Advisory key is synthetic only, observable by second QA session.
     -- Production candidate must prove shared canonical row-lock order.
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-internal-cash-anchor:'||p_branch::text,0));
     UPDATE private.qa_internal_cash_anchor_revision SET revision=revision+1 WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_CASH_SCOPE_NOT_INITIALIZED'; END IF;
   END; $q$;
   REVOKE ALL ON FUNCTION private.qa_internal_cash_anchor_touch(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_internal_cash_anchor_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  // Read and overlay the exact currently installed canonical definitions, not
  // stale copied functions. Only the one known pre-document marker may match.
  for(const name of ['process_treasury_deposit','process_treasury_withdrawal']){
   const signature='public.'+name+'(uuid,uuid,numeric,text)';
   const original=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[signature])).rows[0].definition;
   expect(original.split(marker).length,name).toBe(2);
   expect(original.indexOf('RETURN v_guard;')).toBeGreaterThan(-1);
   expect(original.indexOf('RETURN v_guard;')).toBeLessThan(original.indexOf(marker));
   const overlaid=original.replace(marker,'PERFORM private.qa_internal_cash_anchor_touch(p_branch_id,p_account_id);\n    '+marker);
   await db.query(overlaid);
   const installed=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[signature])).rows[0].definition;
   expect(installed).toContain('PERFORM private.qa_internal_cash_anchor_touch(p_branch_id,p_account_id)');
  }
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function revision(branch:string){
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_internal_cash_anchor_revision WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function invoke(name:'process_treasury_deposit'|'process_treasury_withdrawal',account:string,amount:number,notes='QA internal writer'){
  const result=await runAsPersist(db,ids.users.super_admin,`SELECT public.${name}($1,$2,$3,$4) AS result`,[ids.branchA,account,amount,notes]);
  expect(result.error).toBeUndefined();
  return result.rows[0].result as Result;
 }
 async function posted(id:string){
  return (await db.query<{n:number}>('SELECT count(*)::int AS n FROM public.treasury_transactions WHERE id=$1',[id])).rows[0].n;
 }
 it('actual canonical cash deposit and withdrawal increment exactly once; bank and invalid amount do not',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_internal_success');
  try{
   expect(await revision(ids.branchA)).toBe(0);
   const deposit=await invoke('process_treasury_deposit',cashA,200);
   expect(deposit.success,JSON.stringify(deposit)).toBe(true);
   expect(await posted(deposit.transaction_id!)).toBe(1);
   expect(await revision(ids.branchA)).toBe(1);
   const withdrawal=await invoke('process_treasury_withdrawal',cashA,50);
   expect(withdrawal.success,JSON.stringify(withdrawal)).toBe(true);
   expect(await posted(withdrawal.transaction_id!)).toBe(1);
   expect(await revision(ids.branchA)).toBe(2);
   const bank=await invoke('process_treasury_deposit',ids.treasuryBankA,10);
   expect(bank.success,JSON.stringify(bank)).toBe(true);
   expect(await revision(ids.branchA)).toBe(2);
   const invalid=await invoke('process_treasury_deposit',cashA,0);
   expect(invalid).toMatchObject({error:'INVALID_AMOUNT'});
   expect(await revision(ids.branchA)).toBe(2);
   expect(await revision(ids.branchB)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_internal_success');await db.query('RELEASE SAVEPOINT qa_internal_success');}
  expect(await revision(ids.branchA)).toBe(0);
 });
 it('ordinary downstream failure rolls back revision and movement together',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_internal_failure');
  try{
   await db.query(`
    CREATE FUNCTION private.qa_internal_writer_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN IF NEW.notes='QA internal injected failure' THEN RAISE EXCEPTION 'QA_INJECTED_WRITER_FAILURE'; END IF; RETURN NEW; END; $q$;
    CREATE TRIGGER qa_internal_writer_failure BEFORE INSERT ON public.treasury_transactions FOR EACH ROW EXECUTE FUNCTION private.qa_internal_writer_failure();
   `);
   const failed=await invoke('process_treasury_deposit',cashA,100,'QA internal injected failure');
   expect(failed).toMatchObject({success:false,error:'TRANSACTION_FAILED'});
   expect(await revision(ids.branchA)).toBe(0);
   expect((await db.query<{n:number}>("SELECT count(*)::int AS n FROM public.treasury_transactions WHERE branch_id=$1 AND notes='QA internal injected failure'",[ids.branchA])).rows[0].n).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_internal_failure');await db.query('RELEASE SAVEPOINT qa_internal_failure');}
 });
 it('actual internal writer guard is held until rollback and does not block independent scope',async ctx=>{
  if(!available)return ctx.skip();
  const waiter=openDb(url!),observer=openDb(url!);
  await waiter.connect();await observer.connect();
  await db.query('SAVEPOINT qa_internal_lock');
  await waiter.query('BEGIN');
  let waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false;
  try{
   await waiter.query("SET LOCAL lock_timeout='5s'");
   const pid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   // No external lock acquisition here; the canonical RPC executes it internally.
   const deposit=await invoke('process_treasury_deposit',cashA,100);
   expect(deposit.success,JSON.stringify(deposit)).toBe(true);
   expect(await revision(ids.branchA)).toBe(1);
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)])
    .then(()=>({ok:true})).catch(error=>({ok:false,error}));
   let blocked=false;
   for(let i=0;i<40;i++){
    const state=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
    if(state.rows[0].waiting){blocked=true;break;}
    await new Promise(resolve=>setTimeout(resolve,25));
   }
   expect(blocked).toBe(true);
   const independent=await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)]);
   expect(independent.rows[0].available).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_internal_lock');released=true;
   expect(await waiting).toMatchObject({ok:true});
   expect(await revision(ids.branchA)).toBe(0);
   expect(await posted(deposit.transaction_id!)).toBe(0);
  }finally{
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_internal_lock').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});
   await db.query('RELEASE SAVEPOINT qa_internal_lock').catch(()=>{});
   await waiter.end();await observer.end();
  }
 },30000);
});
