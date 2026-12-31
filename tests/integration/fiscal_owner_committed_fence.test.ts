/**
 * Committed QA proof in an owned, disposable GitHub CI database only.
 * Existing canonical expense/deposit calls keep their definitions and authority.
 * The common fence is the test harness, NOT installed production enforcement.
 */
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const originalUrl=getDbUrl();
let enabled=false;
try{enabled=process.env.GITHUB_ACTIONS==='true'&&process.env.CI==='true'&&['localhost','127.0.0.1','[::1]'].includes(new URL(originalUrl).hostname);}catch{/* disposable service only */}
type State={revision:string;sealed_through:string|null};
type Result={success?:boolean;error?:string;expense_id?:string;transaction_id?:string};
describe.skipIf(!enabled)('fiscal common committed fence: canonical family proof in owned synthetic database',()=>{
 let control:pg.Client,a:pg.Client,b:pg.Client,observer:pg.Client,ids:RlsIds;
 const database='qa_fiscal_'+randomUUID().replace(/-/g,'');
 let created=false,cashA='',cashB='',expenseAccount='',day='',end='',oldClose='';
 const permissions=['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'];
 async function state(db:pg.Client,branch:string,lock=false):Promise<State>{
  return (await db.query<State>('SELECT revision::text,sealed_through::text FROM private.qa_fiscal_scope WHERE branch_id=$1'+(lock?' FOR UPDATE':''),[branch])).rows[0];
 }
 async function authority(db:pg.Client,actor:string,branch:string){
  const r=await runAsPersist(db,actor,`SELECT COALESCE(EXISTS(
     SELECT 1 FROM public.users u JOIN public.branches primary_branch ON primary_branch.id=u.branch_id
     JOIN public.branches target_branch ON target_branch.id=$1
     JOIN public.organizations o ON o.id=target_branch.organization_id
     JOIN public.organization_members m ON m.organization_id=o.id AND m.user_id=u.id
     WHERE u.id=auth.uid() AND u.is_active AND u.role='owner' AND target_branch.is_active AND o.is_active
      AND primary_branch.organization_id=target_branch.organization_id AND m.is_active AND m.membership_role='owner')
     AND public.user_may_access_branch($1)
     AND public.can_permission('accounts.view') AND public.can_permission('reports.financial')
     AND public.can_permission('history.unlimited') AND public.can_permission('accounting.reconciliation.manage'),false) authorized`,[branch]);
  expect(r.error).toBeUndefined();return r.rows[0].authorized===true;
 }
 async function deposit(db:pg.Client,branch:string,account:string,effectiveDate:string,amount:number){
  const s=await state(db,branch,true);
  if(s.sealed_through&&effectiveDate<=s.sealed_through)return {success:false,error:'QA_SEALED_PERIOD'} as Result;
  const r=await runAsPersist(db,ids.users.super_admin,'SELECT public.process_treasury_deposit($1,$2,$3,$4) result',[branch,account,amount,'QA committed period deposit']);
  expect(r.error).toBeUndefined();const result=r.rows[0].result as Result;
  if(result.success)await db.query('UPDATE private.qa_fiscal_scope SET revision=revision+1 WHERE branch_id=$1',[branch]);
  return result;
 }
 async function expense(db:pg.Client,effectiveDate:string,key:string){
  const s=await state(db,ids.branchA,true);
  if(s.sealed_through&&effectiveDate<=s.sealed_through)return {success:false,error:'QA_SEALED_PERIOD'} as Result;
  const r=await runAsPersist(db,ids.users.super_admin,
   "SELECT public.post_shift_expense($1,$2,$3,'supplies','QA committed expense',10,'cash',$4,$5,$6::date,$7) result",
   [key,ids.branchA,ids.shiftA,expenseAccount,cashA,effectiveDate,'QA committed expense']);
  expect(r.error).toBeUndefined();const result=r.rows[0].result as Result&{already_posted?:boolean};
  if(result.success&&!result.already_posted)await db.query('UPDATE private.qa_fiscal_scope SET revision=revision+1 WHERE branch_id=$1',[ids.branchA]);
  return result;
 }
 async function evidence(db:pg.Client){
  return (await db.query<{report:unknown}>('SELECT to_jsonb(c) report FROM public.daily_closes c WHERE id=$1',[oldClose])).rows[0].report;
 }
 async function confirm(db:pg.Client,actor:string,revision:string,request:string,countedCash=100,evidenceRef='QA synthetic owner count evidence'){
  if(!await authority(db,actor,ids.branchA))return 'QA_NOT_OWNER';
  const current=await state(db,ids.branchA,true);
  const prior=(await db.query<{owner_id:string;opening_cash:string;evidence_ref:string;revision:string}>('SELECT owner_id,opening_cash::text,evidence_ref,revision::text FROM private.qa_fiscal_seals WHERE request_id=$1 AND branch_id=$2',[request,ids.branchA])).rows[0];
  if(prior)return prior.owner_id===actor&&Number(prior.opening_cash)===countedCash&&prior.evidence_ref===evidenceRef&&prior.revision===revision?'QA_REPLAY':'QA_DUPLICATE_CONFLICT';
  if(current.revision!==revision)return 'QA_STALE_PREVIEW';
  if(current.sealed_through)return 'QA_ALREADY_SEALED';
  if(!Number.isFinite(countedCash)||countedCash<0||!evidenceRef.trim())return 'QA_EVIDENCE_REQUIRED';
  // Synthetic previous-day fixture, evidence explicitly tied to this exact saved close.
  // No actual business period is closed and no canonical source row is rewritten.
  await db.query(`INSERT INTO private.qa_fiscal_seals(id,branch_id,request_id,owner_id,closed_through,source_close_id,opening_cash,revision,evidence_ref)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[randomUUID(),ids.branchA,request,actor,end,oldClose,countedCash,revision,evidenceRef]);
  await db.query('UPDATE private.qa_fiscal_scope SET sealed_through=$2,revision=revision+1 WHERE branch_id=$1',[ids.branchA,end]);
  return 'QA_SEALED';
 }
 async function waitForBlock(pid:number){
  const deadline=Date.now()+5000;
  while(Date.now()<deadline){
   const r=(await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') waiting",[pid])).rows[0];
   if(r.waiting)return;await new Promise(resolve=>setTimeout(resolve,25));
  }
  throw Error('Expected independent transaction to wait for synthetic fiscal scope');
 }
 beforeAll(async()=>{
  if(!/^qa_fiscal_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
  control=openDb(originalUrl);await control.connect();await control.query('CREATE DATABASE "'+database+'"');created=true;
  const url=new URL(originalUrl);url.pathname='/'+database;const dbUrl=url.toString();
  const migrate=(args:string[])=>execFileSync(process.execPath,['scripts/db/apply-migration.js',...args],{env:{...process.env,SUPABASE_DB_URL:dbUrl},encoding:'utf8',maxBuffer:20*1024*1024});
  migrate(['--file','supabase/ci/stub_auth.sql']);migrate(['--dir','supabase/migrations']);
  for(const path of ['supabase/ci/disable_subscription_guard.sql','supabase/ci/seed_raw_material_branch.sql','supabase/ci/permission_first_role_fixture.sql'])migrate(['--file',path]);
  a=openDb(dbUrl);b=openDb(dbUrl);observer=openDb(dbUrl);for(const db of [a,b,observer])await db.connect();
  await observer.query('BEGIN');ids=await seedRlsFixture(observer);expect(await canImpersonate(observer)).toBe(true);
  await observer.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='owner'",[JSON.stringify(permissions)]);
  await observer.query("UPDATE public.branch_settings SET business_day_mode='shift_span',business_day_start='00:00' WHERE branch_id=$1",[ids.branchA]);
  const cash=async(branch:string)=>(await observer.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[branch])).rows[0].id;
  cashA=await cash(ids.branchA);cashB=await cash(ids.branchB);
  expenseAccount=(await observer.query<{id:string}>("SELECT id FROM public.chart_of_accounts WHERE branch_id=$1 AND account_type='expense' AND is_active LIMIT 1",[ids.branchA])).rows[0].id;
  const dates=(await observer.query<{day:string;prior:string}>("SELECT (opened_at AT TIME ZONE 'Africa/Cairo')::date::text AS day,((opened_at AT TIME ZONE 'Africa/Cairo')::date-1)::text AS prior FROM public.shifts WHERE id=$1",[ids.shiftA])).rows[0];day=dates.day;end=dates.prior;
  oldClose=(await observer.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
    VALUES($1,$2,'closed',now()-interval '1 day',jsonb_build_object('sentinel','QA original immutable previous day')) RETURNING id`,[ids.branchA,end])).rows[0].id;
  await observer.query(`
   CREATE TABLE private.qa_fiscal_scope(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0,sealed_through date);
   CREATE TABLE private.qa_fiscal_seals(id uuid PRIMARY KEY,branch_id uuid NOT NULL UNIQUE,request_id uuid NOT NULL UNIQUE,
     owner_id uuid NOT NULL,closed_through date NOT NULL,source_close_id uuid NOT NULL,opening_cash numeric NOT NULL CHECK(opening_cash>=0),revision bigint NOT NULL,evidence_ref text NOT NULL);
   REVOKE ALL ON private.qa_fiscal_scope,private.qa_fiscal_seals FROM PUBLIC,anon,authenticated,service_role;
  `);
  await observer.query('INSERT INTO private.qa_fiscal_scope(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  await observer.query('COMMIT');
 },180000);
 afterAll(async()=>{
  for(const db of [a,b,observer])if(db){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});}
  if(control){if(created)await control.query('DROP DATABASE "'+database+'" WITH (FORCE)');await control.end();}
 },30000);
 it('shares a committed fence across ordinary canonical writers and the synthetic owner evidence seal',async()=>{
  const original=await evidence(observer),preview=(await state(observer,ids.branchA)).revision;
  expect(preview).toBe('0');
  await a.query('BEGIN');const first=await deposit(a,ids.branchA,cashA,day,200);expect(first.success,JSON.stringify(first)).toBe(true);
  await b.query('BEGIN');await b.query("SET LOCAL lock_timeout='8s'");
  const pid=(await b.query<{pid:number}>('SELECT pg_backend_pid() pid')).rows[0].pid;
  const stale=confirm(b,ids.users.owner,preview,randomUUID());
  try{await waitForBlock(pid);await a.query('COMMIT');expect(await stale).toBe('QA_STALE_PREVIEW');await b.query('COMMIT');}
  finally{await a.query('ROLLBACK').catch(()=>{});await stale.catch(()=>{});await b.query('ROLLBACK').catch(()=>{});}
  expect((await state(observer,ids.branchA)).revision).toBe('1');
  expect((await observer.query<{n:number}>('SELECT count(*)::int n FROM public.treasury_transactions WHERE id=$1',[first.transaction_id])).rows[0].n).toBe(1);
  await a.query('BEGIN');const rolled=await expense(a,day,randomUUID());expect(rolled.success,JSON.stringify(rolled)).toBe(true);await a.query('ROLLBACK');
  expect((await state(observer,ids.branchA)).revision).toBe('1');
  expect((await observer.query<{n:number}>('SELECT count(*)::int n FROM public.expenses WHERE id=$1',[rolled.expense_id])).rows[0].n).toBe(0);
  await a.query('BEGIN');const committed=await expense(a,day,randomUUID());expect(committed.success,JSON.stringify(committed)).toBe(true);await a.query('COMMIT');
  expect((await state(observer,ids.branchA)).revision).toBe('2');
  await b.query('BEGIN');expect(await confirm(b,ids.users.super_admin,'2',randomUUID())).toBe('QA_NOT_OWNER');await b.query('COMMIT');
  await b.query('BEGIN');expect(await confirm(b,ids.users.owner,'2',randomUUID(),100,'')).toBe('QA_EVIDENCE_REQUIRED');await b.query('COMMIT');
  const request=randomUUID();await b.query('BEGIN');expect(await confirm(b,ids.users.owner,'2',request)).toBe('QA_SEALED');
  // Unrelated branch can commit while the owner seal holds selected scope.
  await a.query('BEGIN');const elsewhere=await deposit(a,ids.branchB,cashB,day,20);expect(elsewhere.success,JSON.stringify(elsewhere)).toBe(true);await a.query('COMMIT');await b.query('COMMIT');
  expect(await state(observer,ids.branchA)).toEqual({revision:'3',sealed_through:end});
  expect(await state(observer,ids.branchB)).toEqual({revision:'1',sealed_through:null});
  await b.query('BEGIN');expect(await confirm(b,ids.users.owner,'2',request)).toBe('QA_REPLAY');expect(await confirm(b,ids.users.owner,'2',request,101)).toBe('QA_DUPLICATE_CONFLICT');await b.query('COMMIT');
  await a.query('BEGIN');expect(await expense(a,end,randomUUID())).toMatchObject({success:false,error:'QA_SEALED_PERIOD'});await a.query('COMMIT');
  expect((await state(observer,ids.branchA)).revision).toBe('3');
  await a.query('BEGIN');const next=await expense(a,day,randomUUID());expect(next.success,JSON.stringify(next)).toBe(true);await a.query('COMMIT');
  expect((await state(observer,ids.branchA)).revision).toBe('4');
  expect(await evidence(observer)).toEqual(original);
  const seals=(await observer.query<{owner_id:string;source_close_id:string;opening_cash:string;evidence_ref:string}>('SELECT owner_id,source_close_id,opening_cash::text,evidence_ref FROM private.qa_fiscal_seals WHERE branch_id=$1',[ids.branchA])).rows;
  expect(seals).toEqual([{owner_id:ids.users.owner,source_close_id:oldClose,opening_cash:'100',evidence_ref:'QA synthetic owner count evidence'}]);
 },30000);
});
