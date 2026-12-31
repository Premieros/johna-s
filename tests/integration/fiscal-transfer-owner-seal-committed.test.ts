/** Actual staged transfer/owner seal race, dedicated disposable CI DB only. */
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const originalUrl=getDbUrl();
let enabled=false;
try{enabled=process.env.GITHUB_ACTIONS==='true'&&process.env.CI==='true'&&['localhost','127.0.0.1','[::1]'].includes(new URL(originalUrl).hostname);}catch{/* CI only */}
type Result={success:boolean;error?:string;detail?:string;transaction_id?:string;receipt_id?:string;replay?:boolean;daily_close_id?:string};
describe.skipIf(!enabled)('actual staged treasury transfer vs owner metadata seal, committed race',()=>{
 let control:pg.Client,a:pg.Client,b:pg.Client,observer:pg.Client,ids:RlsIds;
 const database='qa_transferseal_'+randomUUID().replace(/-/g,'');
 let created=false,organization='',sibling='',cashA='',cashC='',periodStart='',periodEnd='';
 const closes:Record<string,string>={},packets:Record<string,unknown>={};
 const packet=(branch:string)=>Object.fromEntries(['cash','bank','card','receivables','payables','inventory','transfers','open_work','period_boundary'].map(domain=>[domain,{reference:'QA synthetic evidence '+branch+' '+domain}]));
 async function cash(branch:string){
  return (await observer.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[branch])).rows[0].id;
 }
 async function transfer(db:pg.Client,amount:number){
  const r=await runAsPersist(db,ids.users.super_admin,"SELECT public.process_treasury_transfer_v2($1,$2,$3,'QA owner seal race') r",[cashA,cashC,amount]);
  expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function confirm(db:pg.Client,p:{id:string;request:string}){
  await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
  try{return (await db.query<{r:Result}>('SELECT private.fiscal_stage_confirm($1,$2,$3) r',[organization,p.id,p.request])).rows[0].r;}
  finally{await db.query('RESET app.user_id');}
 }
 async function revisions(){
  return (await observer.query<{branch_id:string;evidence_revision:number;sealed_through:string|null}>('SELECT branch_id,evidence_revision::int,sealed_through::text FROM private.fiscal_period_registry WHERE organization_id=$1 ORDER BY branch_id',[organization])).rows;
 }
 async function proposal(){
  const rows=await revisions(),id=randomUUID(),request=randomUUID(),rev=Object.fromEntries(rows.map(r=>[r.branch_id,r.evidence_revision]));
  for(const r of rows){
   await observer.query(`INSERT INTO private.fiscal_verified_branch_packet(organization_id,branch_id,period_end,evidence_revision,daily_close_id,original_close_digest,packet)
    SELECT $1,$2,$3,$4,c.id,md5(to_jsonb(c)::text),$6 FROM public.daily_closes c WHERE c.id=$5`,[organization,r.branch_id,periodEnd,r.evidence_revision,closes[r.branch_id],packets[r.branch_id]]);
  }
  await observer.query('INSERT INTO private.fiscal_close_proposal(id,organization_id,proposed_by,request_id,period_end,branch_revisions,evidence) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,organization,ids.users.owner,request,periodEnd,rev,{period_kind:'month',period_start:periodStart,branches:packets}]);
  return {id,request};
 }
 async function waitForBlock(blocker:pg.Client,waiter:pg.Client,promise:Promise<Result>){
  // Both PIDs must be captured before the waiter executes a pending command.
  void promise.catch(()=>{});
  const pidA=(await observer.query<{pid:number}>('SELECT pid FROM pg_stat_activity WHERE application_name=$1',[blocker===a?'qa_transferseal_a':'qa_transferseal_b'])).rows[0].pid;
  const pidB=(await observer.query<{pid:number}>('SELECT pid FROM pg_stat_activity WHERE application_name=$1',[waiter===a?'qa_transferseal_a':'qa_transferseal_b'])).rows[0].pid;
  for(let i=0;i<100;i++){
   if((await observer.query<{blocked:boolean}>('SELECT $1::int=ANY(pg_blocking_pids($2::int)) blocked',[pidA,pidB])).rows[0].blocked)return;
   await new Promise(resolve=>setTimeout(resolve,25));
  }
  throw Error('Independent native transaction did not wait for the expected shared scope');
 }
 async function original(){
  return (await observer.query('SELECT to_jsonb(c) report FROM public.daily_closes c WHERE id=ANY($1::uuid[]) ORDER BY id',[Object.values(closes)])).rows;
 }
 async function postingCount(){
  return (await observer.query('SELECT (SELECT count(*)::int FROM public.treasury_transactions WHERE from_account_id=$1 AND to_account_id=$2) movements,(SELECT count(*)::int FROM private.fiscal_transfer_source WHERE from_account_id=$1 AND to_account_id=$2) source,(SELECT count(*)::int FROM public.journal_entries j JOIN public.treasury_transactions t ON t.id=j.reference_id WHERE t.from_account_id=$1 AND t.to_account_id=$2) journals',[cashA,cashC])).rows[0];
 }
 async function balances(){
  return (await observer.query(`SELECT t.id,COALESCE(sum(l.debit-l.credit),0)::float8 balance FROM public.treasury_accounts t LEFT JOIN public.journal_entry_lines l ON l.account_id=t.account_id WHERE t.id=ANY($1::uuid[]) GROUP BY t.id ORDER BY t.id`,[[cashA,cashC]])).rows;
 }
 async function receiptCount(){return (await observer.query<{n:number}>('SELECT count(*)::int n FROM private.fiscal_period_receipt WHERE organization_id=$1',[organization])).rows[0].n;}
 beforeAll(async()=>{
  if(!/^qa_transferseal_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
  control=openDb(originalUrl);await control.connect();await control.query('CREATE DATABASE "'+database+'"');created=true;
  const url=new URL(originalUrl);url.pathname='/'+database;const dbUrl=url.toString();
  const migrate=(args:string[])=>execFileSync(process.execPath,['scripts/db/apply-migration.js',...args],{env:{...process.env,SUPABASE_DB_URL:dbUrl},encoding:'utf8',maxBuffer:20*1024*1024});
  migrate(['--file','supabase/ci/stub_auth.sql']);migrate(['--dir','supabase/migrations']);
  for(const p of ['supabase/ci/disable_subscription_guard.sql','supabase/ci/seed_raw_material_branch.sql','supabase/ci/permission_first_role_fixture.sql'])migrate(['--file',p]);
  a=openDb(dbUrl);b=openDb(dbUrl);observer=openDb(dbUrl);for(const db of [a,b,observer])await db.connect();
  await a.query("SET application_name='qa_transferseal_a'");await b.query("SET application_name='qa_transferseal_b'");
  await observer.query('BEGIN');ids=await seedRlsFixture(observer);expect(await canImpersonate(observer)).toBe(true);
  organization=(await observer.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  sibling=(await observer.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES('QA race sibling',$1) RETURNING id",[organization])).rows[0].id;
  await observer.query('SELECT public.seed_account_mappings($1)',[sibling]);await observer.query('SELECT public.seed_treasury_accounts($1)',[sibling]);
  await observer.query('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[ids.users.owner,sibling]);
  await observer.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='owner'",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'])]);
  const period=(await observer.query<{first:string;last:string}>("SELECT (date_trunc('month',now() AT TIME ZONE 'Africa/Cairo')::date-interval '2 months')::date::text first,(date_trunc('month',now() AT TIME ZONE 'Africa/Cairo')::date-interval '1 month'-interval '1 day')::date::text last")).rows[0];
  periodStart=period.first;periodEnd=period.last;
  await observer.query("UPDATE public.shifts SET status='closed',closed_at=now()-interval '1 hour',opened_at=now()-interval '2 hours' WHERE id=$1",[ids.shiftA]);
  for(const branch of [ids.branchA,sibling]){
   await observer.query("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time',((now()-interval '30 minutes') AT TIME ZONE 'Africa/Cairo')::time,((now()-interval '30 minutes') AT TIME ZONE 'Africa/Cairo')::time) ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[branch]);
   const old=await runAsPersist(observer,ids.users.super_admin,'SELECT public.day_close($1,$2::date) r',[branch,periodEnd]);
   expect(old.error).toBeUndefined();const result=old.rows[0].r as Result;expect(result.success,JSON.stringify(result)).toBe(true);closes[branch]=result.daily_close_id!;
   packets[branch]=packet(branch);
   const day=(await observer.query<{d:string}>('SELECT private.current_fixed_business_date($1,now())::text d',[branch])).rows[0].d;
   await observer.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at)
    VALUES($1,$2::date,($2::date+(SELECT business_day_start FROM public.branch_settings WHERE branch_id=$1)) AT TIME ZONE 'Africa/Cairo',now())
    ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[branch,day]);
   await observer.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0)',[branch,organization,periodStart]);
  }
  cashA=await cash(ids.branchA);cashC=await cash(sibling);
  const funding=await runAsPersist(observer,ids.users.super_admin,"SELECT public.process_treasury_deposit($1,$2,100,'QA race funding') r",[ids.branchA,cashA]);expect(funding.error).toBeUndefined();expect(funding.rows[0].r).toMatchObject({success:true});
  await observer.query('COMMIT');
 },180000);
 afterAll(async()=>{
  for(const db of [a,b,observer])if(db){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});}
  if(control){if(created)await control.query('DROP DATABASE "'+database+'" WITH (FORCE)');await control.end();}
 },30000);
 it('transfer-first invalidates stale owner preview; seal-first allows only verified new work date and refuses stale source without effects',async()=>{
  const historical=await original(),initial=await revisions();
  expect(initial.every(r=>r.evidence_revision===0&&r.sealed_through===null)).toBe(true);
  // Actual gates remain hard false until substituted in this owned QA database only.
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_treasury_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_transfer_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  const stale=await proposal();
  await a.query('BEGIN');const sent=await transfer(a,10);expect(sent.success,JSON.stringify(sent)).toBe(true);
  await b.query('BEGIN');await b.query("SET LOCAL lock_timeout='8s'");const confirmation=confirm(b,stale);
  try{await waitForBlock(a,b,confirmation);await a.query('COMMIT');expect(await confirmation).toMatchObject({success:false,error:'FISCAL_STALE_PROPOSAL'});await b.query('COMMIT');}
  finally{await a.query('ROLLBACK').catch(()=>{});await confirmation.catch(()=>{});await b.query('ROLLBACK').catch(()=>{});}
  expect(await receiptCount()).toBe(0);expect(await postingCount()).toEqual({movements:1,source:1,journals:2});
  expect((await revisions()).every(r=>r.evidence_revision===1&&r.sealed_through===null)).toBe(true);
  const current=await proposal();
  await b.query('BEGIN');const sealed=await confirm(b,current);expect(sealed,JSON.stringify(sealed)).toMatchObject({success:true,replay:false});
  await a.query('BEGIN');await a.query("SET LOCAL lock_timeout='8s'");const next=transfer(a,5);
  try{await waitForBlock(b,a,next);await b.query('COMMIT');expect(await next).toMatchObject({success:true});await a.query('COMMIT');}
  finally{await b.query('ROLLBACK').catch(()=>{});await next.catch(()=>{});await a.query('ROLLBACK').catch(()=>{});}
  // Canonical transfer has no caller date. Its verified current date AFTER a
  // past month seal is allowed; never fabricate a historical-date argument.
  expect(await receiptCount()).toBe(1);expect(await postingCount()).toEqual({movements:2,source:2,journals:4});
  expect((await revisions()).every(r=>r.evidence_revision===3&&r.sealed_through===periodEnd)).toBe(true);
  const before=await postingCount(),beforeRev=await revisions(),beforeBalances=await balances();
  // Synthetic stale old operational state cannot be resolved as current date.
  // Actual canonical transfer must fail closed before any debit/credit/journal.
  await a.query('BEGIN');await a.query('UPDATE public.business_day_state SET business_date=$2 WHERE branch_id=$1',[sibling,periodEnd]);
  const refused=await transfer(a,1);expect(refused).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(refused.detail).toContain('FISCAL_EFFECTIVE_DATE_UNKNOWN');await a.query('ROLLBACK');
  expect(await postingCount()).toEqual(before);expect(await revisions()).toEqual(beforeRev);expect(await balances()).toEqual(beforeBalances);
  expect(await original()).toEqual(historical);
 },30000);
});
