/**
 * QA only: internal revision touch for canonical expense posting/reversal.
 * Actual installed definitions are temporarily overlaid on an owned local
 * integration database transaction. All definitions and data roll back.
 * No production migration, close, owner activation, or historical rewrite.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-internal-expense-anchor:'+branch;
type Result={success?:boolean;error?:string;expense_id?:string;already_posted?:boolean;already_reversed?:boolean;affects_shift_cash?:boolean};

describe.skipIf(!local)('QA actual canonical expense revision and native rollback, never installed',()=>{
 let db:pg.Client,ids:RlsIds,available=false,cash='',main='',expenseAccount='',day='';
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);
  if(!available)return;
  cash=(await db.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[ids.branchA])).rows[0].id;
  main=(await db.query<{id:string}>("SELECT t.id FROM public.treasury_accounts t JOIN public.branches b ON b.organization_id=t.organization_id WHERE b.id=$1 AND t.scope='organization' AND t.kind='main_cash' AND t.is_active LIMIT 1",[ids.branchA])).rows[0].id;
  expenseAccount=(await db.query<{id:string}>("SELECT id FROM public.chart_of_accounts WHERE branch_id=$1 AND account_type='expense' AND is_active LIMIT 1",[ids.branchA])).rows[0].id;
  day=(await db.query<{day:string}>("SELECT (opened_at AT TIME ZONE 'Africa/Cairo')::date::text AS day FROM public.shifts WHERE id=$1",[ids.shiftA])).rows[0].day;
  await db.query(`
   CREATE TABLE private.qa_expense_anchor_revision(
    branch_id uuid PRIMARY KEY REFERENCES public.branches(id),
    fiscal_revision bigint NOT NULL DEFAULT 0 CHECK(fiscal_revision>=0),
    cash_revision bigint NOT NULL DEFAULT 0 CHECK(cash_revision>=0)
   );
   REVOKE ALL ON TABLE private.qa_expense_anchor_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_expense_anchor_touch(p_branch uuid,p_cash boolean)
   RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     -- Conservative fiscal/source invalidation for every successful expense;
     -- the drawer-specific marker uses existing canonical funding classification.
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-internal-expense-anchor:'||p_branch::text,0));
     UPDATE private.qa_expense_anchor_revision
     SET fiscal_revision=fiscal_revision+1,cash_revision=cash_revision+CASE WHEN p_cash THEN 1 ELSE 0 END
     WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_EXPENSE_SCOPE_NOT_INITIALIZED'; END IF;
   END; $q$;
   REVOKE ALL ON FUNCTION private.qa_expense_anchor_touch(uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_expense_anchor_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  const overlays=[
   {signature:'public.post_shift_expense(text,uuid,uuid,text,text,numeric,text,uuid,uuid,date,text)',marker:'INSERT INTO public.expenses(',call:'PERFORM private.qa_expense_anchor_touch(p_branch_id,v_affects_shift_cash);',retry:"'already_posted', true"},
   {signature:'public.reverse_shift_expense(uuid,text)',marker:'IF v_treasury.branch_id = v_expense.branch_id THEN',call:'PERFORM private.qa_expense_anchor_touch(v_expense.branch_id,v_affects_shift_cash);',retry:"'already_reversed', true"},
  ];
  for(const spec of overlays){
   const original=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[spec.signature])).rows[0].definition;
   expect(original.split(spec.marker).length,spec.signature).toBe(2);
   expect(original.indexOf(spec.retry)).toBeGreaterThan(-1);
   expect(original.indexOf(spec.retry)).toBeLessThan(original.indexOf(spec.marker));
   // The retry returns before the marker. The touch occurs before ordinary
   // source/journal mutation, but after existing validation and row locks.
   await db.query(original.replace(spec.marker,spec.call+'\n  '+spec.marker));
  }
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function revisions(branch=ids.branchA){
  const row=(await db.query<{fiscal_revision:string;cash_revision:string}>('SELECT fiscal_revision,cash_revision FROM private.qa_expense_anchor_revision WHERE branch_id=$1',[branch])).rows[0];
  return [Number(row.fiscal_revision),Number(row.cash_revision)];
 }
 async function post(key:string,treasury:string,notes='QA internal expense'){
  const r=await runAsPersist(db,ids.users.super_admin,
   "SELECT public.post_shift_expense($1,$2,$3,'supplies','QA expense',30,'cash',$4,$5,$6::date,$7) AS result",
   [key,ids.branchA,ids.shiftA,expenseAccount,treasury,day,notes]);
  expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 async function reverse(id:string,reason='QA internal reversal'){
  const r=await runAsPersist(db,ids.users.super_admin,'SELECT public.reverse_shift_expense($1,$2) AS result',[id,reason]);
  expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 async function drawer(){
  return Number((await db.query<{amount:string}>('SELECT public._compute_shift_expected_cash($1)::text AS amount',[ids.shiftA])).rows[0].amount);
 }
 async function expenseState(id:string){
  return (await db.query<{status:string}>('SELECT status FROM public.expenses WHERE id=$1',[id])).rows[0]?.status;
 }
 async function closeDigest(){
  return (await db.query<{digest:string}>("SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) AS digest FROM public.daily_closes x WHERE branch_id=$1",[ids.branchA])).rows[0].digest;
 }
 it('actual cash expense and reversal revise once; duplicate post/reversal do not revise or duplicate cash',async ctx=>{
  if(!available)return ctx.skip();
  const before=await drawer(),closed=await closeDigest();
  await db.query('SAVEPOINT qa_expense_cash');
  try{
   const key=randomUUID(),posted=await post(key,cash);
   expect(posted).toMatchObject({success:true,already_posted:false,affects_shift_cash:true});
   expect(await revisions()).toEqual([1,1]);expect(await drawer()).toBeCloseTo(before-30,2);
   expect(await post(key,cash)).toMatchObject({success:true,already_posted:true,expense_id:posted.expense_id});
   expect(await revisions()).toEqual([1,1]);expect(await drawer()).toBeCloseTo(before-30,2);
   const reversed=await reverse(posted.expense_id!);
   expect(reversed).toMatchObject({success:true,already_reversed:false,affects_shift_cash:true});
   expect(await revisions()).toEqual([2,2]);expect(await drawer()).toBeCloseTo(before,2);
   expect(await reverse(posted.expense_id!)).toMatchObject({success:true,already_reversed:true});
   expect(await revisions()).toEqual([2,2]);expect(await expenseState(posted.expense_id!)).toBe('voided');
   expect(await revisions(ids.branchB)).toEqual([0,0]);expect(await closeDigest()).toBe(closed);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_expense_cash');await db.query('RELEASE SAVEPOINT qa_expense_cash');}
  expect(await revisions()).toEqual([0,0]);expect(await drawer()).toBeCloseTo(before,2);
 });
 it('bank and main funding leave branch drawer unchanged but still invalidate fiscal/source preparation',async ctx=>{
  if(!available)return ctx.skip();
  const before=await drawer();
  await db.query('SAVEPOINT qa_expense_non_cash');
  try{
   const bank=await post(randomUUID(),ids.treasuryBankA);
   expect(bank).toMatchObject({success:true,affects_shift_cash:false});expect(await revisions()).toEqual([1,0]);
   expect(await reverse(bank.expense_id!)).toMatchObject({success:true,already_reversed:false,affects_shift_cash:false});expect(await revisions()).toEqual([2,0]);
   const central=await post(randomUUID(),main);
   expect(central).toMatchObject({success:true,affects_shift_cash:false});expect(await revisions()).toEqual([3,0]);
   expect(await reverse(central.expense_id!)).toMatchObject({success:true,already_reversed:false,affects_shift_cash:false});expect(await revisions()).toEqual([4,0]);
   expect(await drawer()).toBeCloseTo(before,2);expect(await revisions(ids.branchB)).toEqual([0,0]);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_expense_non_cash');await db.query('RELEASE SAVEPOINT qa_expense_non_cash');}
  expect(await revisions()).toEqual([0,0]);
 });
 it('ordinary expense posting/reversal failure rolls back revision and exact original cash source',async ctx=>{
  if(!available)return ctx.skip();
  const before=await drawer();
  await db.query('SAVEPOINT qa_expense_failure');
  try{
   await db.query(`
    CREATE FUNCTION private.qa_expense_anchor_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN
      IF TG_OP='INSERT' AND NEW.notes='QA injected post failure' THEN RAISE EXCEPTION 'QA_EXPENSE_WRITE_FAILURE'; END IF;
      IF TG_OP='UPDATE' AND NEW.void_reason='QA injected reversal failure' THEN RAISE EXCEPTION 'QA_EXPENSE_REVERSAL_FAILURE'; END IF;
      RETURN NEW;
    END; $q$;
    CREATE TRIGGER qa_expense_anchor_failure BEFORE INSERT OR UPDATE ON public.expenses FOR EACH ROW EXECUTE FUNCTION private.qa_expense_anchor_failure();
   `);
   expect(await post(randomUUID(),cash,'QA injected post failure')).toMatchObject({success:false,error:'EXPENSE_POST_FAILED'});
   expect(await revisions()).toEqual([0,0]);expect(await drawer()).toBeCloseTo(before,2);
   const original=await post(randomUUID(),cash);
   expect(original.success).toBe(true);expect(await revisions()).toEqual([1,1]);
   expect(await reverse(original.expense_id!,'QA injected reversal failure')).toMatchObject({success:false,error:'EXPENSE_REVERSAL_FAILED'});
   expect(await revisions()).toEqual([1,1]);expect(await expenseState(original.expense_id!)).toBe('posted');
   expect(await drawer()).toBeCloseTo(before-30,2);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_expense_failure');await db.query('RELEASE SAVEPOINT qa_expense_failure');}
  expect(await revisions()).toEqual([0,0]);expect(await drawer()).toBeCloseTo(before,2);
 });
 it('actual internally guarded expense holds same scope until rollback; another branch proceeds',async ctx=>{
  if(!available)return ctx.skip();
  const waiter=openDb(url!),observer=openDb(url!);
  await waiter.connect();await observer.connect();
  const before=await drawer();
  await db.query('SAVEPOINT qa_expense_wait');await waiter.query('BEGIN');
  let waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false;
  try{
   await waiter.query("SET LOCAL lock_timeout='5s'");
   const pid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const original=await post(randomUUID(),cash);
   expect(original.success).toBe(true);expect(await revisions()).toEqual([1,1]);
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
   await db.query('ROLLBACK TO SAVEPOINT qa_expense_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});
   expect(await revisions()).toEqual([0,0]);expect(await expenseState(original.expense_id!)).toBeUndefined();
   expect(await drawer()).toBeCloseTo(before,2);
  }finally{
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_expense_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});
   await db.query('RELEASE SAVEPOINT qa_expense_wait').catch(()=>{});
   await waiter.end();await observer.end();
  }
 },30000);
});
