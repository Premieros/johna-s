/**
 * QA only: real canonical same-organization cash transfers with a synthetic
 * internal multi-scope revision touch. No runtime migration, live operation
 * or fiscal closure. The owned local DB transaction restores all definitions.
 * This is NOT final lock order: canonical account locks currently precede the
 * insertion marker. The future production path must establish a common order.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const marker="v_number := (public.next_document_number('treasury')->>'number')::text;";
const scope=(branch:string)=>'qa-internal-transfer-anchor:'+branch;
type Result={success?:boolean;error?:string;transaction_id?:string};

describe.skipIf(!local)('QA real canonical two-scope cash transfer revision, never installed',()=>{
 let db:pg.Client,ids:RlsIds,available=false,sibling='',cashA='',cashC='',bankC='',main='';
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);
  if(!available)return;
  const organization=(await db.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  sibling=(await db.query<{id:string}>('INSERT INTO public.branches(name,organization_id) VALUES($1,$2) RETURNING id',['QA same organization '+randomUUID(),organization])).rows[0].id;
  await db.query('SELECT public.seed_account_mappings($1)',[sibling]);
  await db.query('SELECT public.seed_treasury_accounts($1)',[sibling]);
  async function account(branch:string,kind:string){
   return (await db.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind=$2 AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[branch,kind])).rows[0].id;
  }
  cashA=await account(ids.branchA,'branch_cash');cashC=await account(sibling,'branch_cash');bankC=await account(sibling,'bank');
  main=(await db.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE organization_id=$1 AND scope='organization' AND kind='main_cash' AND is_active LIMIT 1",[organization])).rows[0].id;
  // Actual supported opening operations, synthetic transaction only.
  for(const [id,amount] of [[cashA,300],[ids.treasuryBankA,100]] as const){
   const r=await runAsPersist(db,ids.users.super_admin,'SELECT public.process_treasury_deposit($1,$2,$3,$4) AS result',[ids.branchA,id,amount,'QA funding']);
   expect(r.error).toBeUndefined();expect(r.rows[0].result).toMatchObject({success:true});
  }
  await db.query(`
   CREATE TABLE private.qa_transfer_anchor_revision(
     branch_id uuid PRIMARY KEY REFERENCES public.branches(id),revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0)
   );
   REVOKE ALL ON TABLE private.qa_transfer_anchor_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_transfer_anchor_touch(p_from uuid,p_to uuid) RETURNS void
   LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   DECLARE target uuid;
   BEGIN
     -- Called only after existing canonical validations. A cash anchor is a
     -- branch cash observation, not bank/main/card or full fiscal balance.
     FOR target IN
       SELECT DISTINCT a.branch_id FROM public.treasury_accounts a
       WHERE a.id IN(p_from,p_to) AND a.scope='branch' AND a.kind='branch_cash' AND a.account_type='cash' AND a.is_active
       ORDER BY a.branch_id
     LOOP
       PERFORM pg_advisory_xact_lock(hashtextextended('qa-internal-transfer-anchor:'||target::text,0));
       UPDATE private.qa_transfer_anchor_revision SET revision=revision+1 WHERE branch_id=target;
       IF NOT FOUND THEN RAISE EXCEPTION 'QA_TRANSFER_SCOPE_NOT_INITIALIZED'; END IF;
     END LOOP;
   END; $q$;
   REVOKE ALL ON FUNCTION private.qa_transfer_anchor_touch(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_transfer_anchor_revision(branch_id) VALUES($1),($2),($3)',[ids.branchA,sibling,ids.branchB]);
  const signature='public.process_treasury_transfer_v2(uuid,uuid,numeric,text)';
  const original=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[signature])).rows[0].definition;
  expect(original.split(marker).length).toBe(2);
  // The selected insertion point follows ordinary transfer validation and
  // available funds verification. This is a test marker, not a production patch.
  expect(original.indexOf('INSUFFICIENT_TREASURY_BALANCE')).toBeGreaterThan(-1);
  expect(original.indexOf('INSUFFICIENT_TREASURY_BALANCE')).toBeLessThan(original.indexOf(marker));
  await db.query(original.replace(marker,'PERFORM private.qa_transfer_anchor_touch(p_from_account_id,p_to_account_id);\n  '+marker));
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function revisions(){
  const r=await db.query<{branch_id:string;revision:string}>('SELECT branch_id,revision FROM private.qa_transfer_anchor_revision WHERE branch_id=ANY($1::uuid[])',[[ids.branchA,sibling,ids.branchB]]);
  const map=new Map(r.rows.map(x=>[x.branch_id,Number(x.revision)]));
  return [map.get(ids.branchA),map.get(sibling),map.get(ids.branchB)];
 }
 async function invoke(from:string,to:string,amount:number,notes='QA internal transfer'){
  const r=await runAsPersist(db,ids.users.super_admin,'SELECT public.process_treasury_transfer_v2($1,$2,$3,$4) AS result',[from,to,amount,notes]);
  expect(r.error).toBeUndefined();
  return r.rows[0].result as Result;
 }
 async function succeeded(from:string,to:string,amount:number){
  const r=await invoke(from,to,amount);expect(r.success,JSON.stringify(r)).toBe(true);
  expect(await posted(r.transaction_id!)).toBe(1);return r.transaction_id!;
 }
 async function posted(id:string){
  return (await db.query<{n:number}>('SELECT count(*)::int AS n FROM public.treasury_transactions WHERE id=$1',[id])).rows[0].n;
 }
 async function closes(){
  return (await db.query<{snapshot:string}>("SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) AS snapshot FROM public.daily_closes x WHERE branch_id=ANY($1::uuid[])",[[ids.branchA,sibling,ids.branchB]])).rows[0].snapshot;
 }
 it('same-org opposite cash transfers touch both branch scopes; cash to bank/main touches cash once; bank-only does not touch cash',async ctx=>{
  if(!available)return ctx.skip();
  const before=await closes();
  await db.query('SAVEPOINT qa_transfer_effects');
  try{
   await succeeded(cashA,cashC,40);expect(await revisions()).toEqual([1,1,0]);
   await succeeded(cashC,cashA,10);expect(await revisions()).toEqual([2,2,0]);
   await succeeded(cashA,ids.treasuryBankA,10);expect(await revisions()).toEqual([3,2,0]);
   await succeeded(cashA,main,10);expect(await revisions()).toEqual([4,2,0]);
   await succeeded(ids.treasuryBankA,bankC,10);expect(await revisions()).toEqual([4,2,0]);
   expect(await invoke(cashA,cashC,0)).toMatchObject({error:'INVALID_AMOUNT'});
   expect(await revisions()).toEqual([4,2,0]);
   expect(await closes()).toBe(before);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_transfer_effects');await db.query('RELEASE SAVEPOINT qa_transfer_effects');}
  expect(await revisions()).toEqual([0,0,0]);expect(await closes()).toBe(before);
 });
 it('ordinary downstream failure restores both revisions and creates no movement',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_transfer_failure');
  try{
   await db.query(`
    CREATE FUNCTION private.qa_transfer_anchor_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN IF NEW.notes='QA transfer injected failure' THEN RAISE EXCEPTION 'QA_TRANSFER_WRITE_FAILURE'; END IF; RETURN NEW; END; $q$;
    CREATE TRIGGER qa_transfer_anchor_failure BEFORE INSERT ON public.treasury_transactions FOR EACH ROW EXECUTE FUNCTION private.qa_transfer_anchor_failure();
   `);
   expect(await invoke(cashA,cashC,20,'QA transfer injected failure')).toMatchObject({success:false,error:'TRANSACTION_FAILED'});
   expect(await revisions()).toEqual([0,0,0]);
   expect((await db.query<{n:number}>("SELECT count(*)::int AS n FROM public.treasury_transactions WHERE branch_id=$1 AND notes='QA transfer injected failure'",[ids.branchA])).rows[0].n).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_transfer_failure');await db.query('RELEASE SAVEPOINT qa_transfer_failure');}
 });
 it('actual internal transfer holds both scopes in native transactions; unrelated scope proceeds and rollback restores both',async ctx=>{
  if(!available)return ctx.skip();
  const waiter=openDb(url!),observer=openDb(url!);
  await waiter.connect();await observer.connect();
  await db.query('SAVEPOINT qa_transfer_lock');await waiter.query('BEGIN');
  let waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false;
  try{
   await waiter.query("SET LOCAL lock_timeout='5s'");
   const pid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const transaction=await succeeded(cashA,cashC,25);
   expect(await revisions()).toEqual([1,1,0]);
   // Both acquired by the canonical writer itself (not by its caller).
   for(const branch of [ids.branchA,sibling]){
    const q=await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(branch)]);
    expect(q.rows[0].available).toBe(false);
   }
   const unrelated=await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)]);
   expect(unrelated.rows[0].available).toBe(true);
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(sibling)])
    .then(()=>({ok:true})).catch(error=>({ok:false,error}));
   let blocked=false;
   for(let i=0;i<40;i++){
    const state=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
    if(state.rows[0].waiting){blocked=true;break;}
    await new Promise(resolve=>setTimeout(resolve,25));
   }
   expect(blocked).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_transfer_lock');released=true;
   expect(await waiting).toMatchObject({ok:true});
   expect(await revisions()).toEqual([0,0,0]);expect(await posted(transaction)).toBe(0);
  }finally{
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_transfer_lock').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});
   await db.query('RELEASE SAVEPOINT qa_transfer_lock').catch(()=>{});
   await waiter.end();await observer.end();
  }
 },30000);
});
