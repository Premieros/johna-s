/**
 * Committed branch-local day close scheduling rehearsal. New disposable local CI
 * database only; canonical day_close and date/window functions are unmodified.
 * Tests the private disabled staged single-branch worker in an owned fixture, never deployed cron.
 */
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {attachRawComponentToUnit} from './componentTestFixtures';
const originalUrl=getDbUrl();
let enabled=false;
try{enabled=process.env.GITHUB_ACTIONS==='true'&&process.env.CI==='true'&&['localhost','127.0.0.1','[::1]'].includes(new URL(originalUrl).hostname);}catch{/* CI only */}
type CloseResult={success:boolean;kind?:string;business_date?:string;closed_at?:string;error?:string;daily_close_id?:string;already_closed?:boolean;rolled_over?:boolean;shift_preserved?:boolean;closed_business_date?:string};
describe.skipIf(!enabled)('committed branch-local configured cutoff and day close retirement rehearsal',()=>{
 let control:pg.Client,a:pg.Client,b:pg.Client,observer:pg.Client,ids:RlsIds;
 const database='qa_stage_scheduler_'+randomUUID().replace(/-/g,'');
 let created=false,oldSale='',missingSource='';
 const org:Record<string,string>={};
 const due:Record<string,string>={},old:Record<string,string>={};
 async function saved(db:pg.Client,branch:string,date:string){
  return (await db.query('SELECT id,closed_at,report_snapshot FROM public.daily_closes WHERE branch_id=$1 AND business_date=$2::date',[branch,date])).rows;
 }
 async function revision(branch:string){
  return Number((await observer.query<{revision:string}>('SELECT evidence_revision AS revision FROM private.fiscal_period_registry WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function close(db:pg.Client,branch:string,date:string){
  const r=await runAsPersist(db,ids.users.super_admin,'SELECT public.day_close($1,$2::date) result',[branch,date]);
  expect(r.error).toBeUndefined();return r.rows[0].result as CloseResult;
 }
 async function stagedBranch(db:pg.Client,branch:string):Promise<CloseResult>{
  return (await db.query<{r:CloseResult}>('SELECT private.fiscal_scheduler_stage_close($1) r',[branch])).rows[0].r;
 }
 async function recordedSource(branch:string,sale:string){
  return (await observer.query<{d:string|null}>('SELECT private.fiscal_stage_saved_sale_date($1,$2,$3)::text d',[org[branch],branch,sale])).rows[0].d;
 }
 async function currentDate(branch:string){
  return (await observer.query<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[org[branch],branch])).rows[0].d;
 }
 async function state(branch:string){
  return (await observer.query<{work_date:string}>('SELECT business_date::text AS work_date FROM public.business_day_state WHERE branch_id=$1',[branch])).rows[0].work_date;
 }
 beforeAll(async()=>{
  if(!/^qa_stage_scheduler_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
  control=openDb(originalUrl);await control.connect();await control.query('CREATE DATABASE "'+database+'"');created=true;
  const url=new URL(originalUrl);url.pathname='/'+database;const dbUrl=url.toString();
  const migrate=(args:string[])=>execFileSync(process.execPath,['scripts/db/apply-migration.js',...args],{env:{...process.env,SUPABASE_DB_URL:dbUrl},encoding:'utf8',maxBuffer:20*1024*1024});
  migrate(['--file','supabase/ci/stub_auth.sql']);migrate(['--dir','supabase/migrations']);
  for(const path of ['supabase/ci/disable_subscription_guard.sql','supabase/ci/seed_raw_material_branch.sql','supabase/ci/permission_first_role_fixture.sql'])migrate(['--file',path]);
  a=openDb(dbUrl);b=openDb(dbUrl);observer=openDb(dbUrl);for(const db of [a,b,observer])await db.connect();
  await observer.query('BEGIN');ids=await seedRlsFixture(observer);expect(await canImpersonate(observer)).toBe(true);
  await observer.query("UPDATE public.branch_settings SET business_day_mode='fixed_time',business_day_start='08:00',business_day_end='02:30' WHERE branch_id=$1",[ids.branchA]);
  await observer.query("UPDATE public.branch_settings SET business_day_mode='fixed_time',business_day_start='00:00',business_day_end='23:00' WHERE branch_id=$1",[ids.branchB]);
  for(const branch of [ids.branchA,ids.branchB]){
   const d=(await observer.query<{due:string;old:string}>(`WITH candidates AS (
      SELECT gs::date d FROM generate_series((now() AT TIME ZONE 'Africa/Cairo')::date-3,(now() AT TIME ZONE 'Africa/Cairo')::date,interval '1 day') gs)
     SELECT d::text due,(d-1)::text old FROM candidates WHERE private.business_day_fixed_cutoff($1,d)<=now()
     AND private.business_day_fixed_cutoff($1,d+1)>now() ORDER BY d DESC LIMIT 1`,[branch])).rows[0];
   due[branch]=d.due;old[branch]=d.old;
   org[branch]=(await observer.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[branch])).rows[0].organization_id;
  }
  // Synthetic old source: the actual canonical closing report will retain the
  // sale within the exact stored window. No external/customer data is used.
  oldSale=randomUUID();missingSource=randomUUID();
  for(const [sale,at] of [[oldSale,old[ids.branchA]+' 10:00'],[missingSource,'2000-01-01 00:00']]){
   await observer.query(`INSERT INTO public.sales(id,invoice_number,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at)
    VALUES($1,$2,$3,$4,20,0,0,20,20,'cash','completed',$5::timestamp AT TIME ZONE 'Africa/Cairo')`,[sale,'QA-DAY-'+sale,ids.branchA,ids.whA,at]);
  }
  await observer.query("UPDATE public.shifts SET status='closed',closed_at=now()-interval '1 hour',opened_at=now()-interval '2 hours' WHERE id IN ($1,$2)",[ids.shiftA,ids.shiftB]);
  for(const branch of [ids.branchA,ids.branchB]){
   const original=await close(observer,branch,old[branch]);expect(original,JSON.stringify(original)).toMatchObject({success:true,already_closed:false});
   expect(await saved(observer,branch,old[branch])).toHaveLength(1);
   await observer.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at)
    VALUES($1,$2::date,private.business_day_fixed_cutoff($1,$2::date-1),now())
    ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[branch,due[branch]]);
  }
  // Ordinary closed-shift A and spanning open-shift B exercise both actual
  // canonical manual day-close branches independently.
  await observer.query("UPDATE public.shifts SET opened_at=(($2::date+time '08:00') AT TIME ZONE 'Africa/Cairo'),closed_at=private.business_day_fixed_cutoff($3,$2::date)-interval '1 minute',status='closed' WHERE id=$1",[ids.shiftA,due[ids.branchA],ids.branchA]);
  await observer.query("UPDATE public.shifts SET opened_at=($2::date::timestamp AT TIME ZONE 'Africa/Cairo'),closed_at=NULL,status='open' WHERE id=$1",[ids.shiftB,due[ids.branchB]]);
  for(const branch of [ids.branchA,ids.branchB])await observer.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,sealed_through,first_period_start,evidence_revision) VALUES($1,$2,$3,$3,0)',[branch,org[branch],old[branch]]);
  await observer.query('COMMIT');
 },180000);
 afterAll(async()=>{
  for(const db of [a,b,observer])if(db){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});}
  if(control){if(created)await control.query('DROP DATABASE "'+database+'" WITH (FORCE)');await control.end();}
 },30000);
 it('actual configured date helpers distinguish overnight cutoff, opening gap and other branch at year boundary',async()=>{
  async function dates(branch:string,at:string){
   return (await observer.query<{nominal:string;reachable:string}>("SELECT private.current_fixed_business_date($1,$2::timestamp AT TIME ZONE 'Africa/Cairo')::text nominal,private.max_reachable_business_state_date($1,$2::timestamp AT TIME ZONE 'Africa/Cairo')::text reachable",[branch,at])).rows[0];
  }
  expect(await dates(ids.branchA,'2027-01-01 00:30')).toEqual({nominal:'2026-12-31',reachable:'2026-12-31'});
  expect(await dates(ids.branchA,'2027-01-01 02:29')).toEqual({nominal:'2026-12-31',reachable:'2026-12-31'});
  expect(await dates(ids.branchA,'2027-01-01 02:30')).toEqual({nominal:'2026-12-31',reachable:'2027-01-01'});
  expect(await dates(ids.branchA,'2027-01-01 07:59')).toEqual({nominal:'2026-12-31',reachable:'2027-01-01'});
  expect(await dates(ids.branchA,'2027-01-01 08:00')).toEqual({nominal:'2027-01-01',reachable:'2027-01-01'});
  expect(await dates(ids.branchB,'2027-01-01 00:30')).toEqual({nominal:'2027-01-01',reachable:'2027-01-01'});
  expect((await observer.query<{cutoff:string}>("SELECT (private.business_day_fixed_cutoff($1,'2026-12-31') AT TIME ZONE 'Africa/Cairo')::text cutoff",[ids.branchA])).rows[0].cutoff).toBe('2027-01-01 02:30:00');
  expect((await observer.query<{cutoff:string}>("SELECT (private.business_day_fixed_cutoff($1,'2026-12-31') AT TIME ZONE 'Africa/Cairo')::text cutoff",[ids.branchB])).rows[0].cutoff).toBe('2026-12-31 23:00:00');
 });
 it('hard-false stage and exact immutable source resolution leave all real writer settings untouched',async()=>{
  for(const branch of [ids.branchA,ids.branchB]){
   expect(await stagedBranch(observer,branch)).toMatchObject({success:false,error:'FISCAL_SCHEDULER_NOT_READY'});
   expect(await currentDate(branch)).toBeNull(); // due but not rolled forward
   expect(await revision(branch)).toBe(0);
   expect(await state(branch)).toBe(due[branch]);
  }
  const acl=(await observer.query("SELECT has_function_privilege('authenticated','private.fiscal_scheduler_stage_close(uuid)','EXECUTE') auth,has_function_privilege('service_role','private.fiscal_scheduler_stage_close(uuid)','EXECUTE') service,has_function_privilege('anon','private.fiscal_scheduler_stage_close(uuid)','EXECUTE') anon")).rows[0];
  expect(acl).toEqual({auth:false,service:false,anon:false});
  const original=await saved(observer,ids.branchA,old[ids.branchA]);
  expect(original[0].report_snapshot.sales_details).toEqual(expect.arrayContaining([expect.objectContaining({sale_id:oldSale})]));
  expect(await recordedSource(ids.branchA,oldSale)).toBe(old[ids.branchA]);
  expect(await recordedSource(ids.branchA,missingSource)).toBeNull();
  expect(await recordedSource(ids.branchB,oldSale)).toBeNull();
  await observer.query('BEGIN');
  try{await expect(observer.query('SELECT private.fiscal_assert_open_date($1,$2,$3)',[org[ids.branchA],ids.branchA,old[ids.branchA]])).rejects.toThrow('FISCAL_PERIOD_SEALED');}
  finally{await observer.query('ROLLBACK');}
  expect(await saved(observer,ids.branchA,old[ids.branchA])).toEqual(original);
 });
 it('single-branch staged worker commits system-owned close and recovery independently in disposable QA only',async()=>{
  // This unique database is destroyed after tests. Substitute both hard-false
  // predicates here only so independent native sessions can exercise the package.
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_scheduler_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
  const originals=await Promise.all([saved(observer,ids.branchA,old[ids.branchA]),saved(observer,ids.branchB,old[ids.branchB])]);
  await a.query('BEGIN');const aPending=await stagedBranch(a,ids.branchA);expect(aPending,JSON.stringify(aPending)).toMatchObject({success:true,kind:'snapshot',business_date:due[ids.branchA]});
  expect(await saved(observer,ids.branchA,due[ids.branchA])).toHaveLength(0);
  await b.query('BEGIN');await b.query("SET LOCAL lock_timeout='5s'");
  const bPending=await stagedBranch(b,ids.branchB);expect(bPending,JSON.stringify(bPending)).toMatchObject({success:true,kind:'snapshot',business_date:due[ids.branchB]});
  await b.query('COMMIT');await a.query('ROLLBACK');
  expect(await revision(ids.branchA)).toBe(0);expect(await revision(ids.branchB)).toBe(1);
  expect(await saved(observer,ids.branchA,due[ids.branchA])).toHaveLength(0);expect(await state(ids.branchA)).toBe(due[ids.branchA]);
  expect((await observer.query<{status:string}>('SELECT status FROM public.shifts WHERE id=$1',[ids.shiftB])).rows[0].status).toBe('open');
  await a.query('BEGIN');const again=await stagedBranch(a,ids.branchA);expect(again,JSON.stringify(again)).toMatchObject({success:true,kind:'snapshot',business_date:due[ids.branchA]});await a.query('COMMIT');
  const generated:Record<string,unknown[]>={};
  for(const branch of [ids.branchA,ids.branchB]){
   const report=await saved(observer,branch,due[branch]);expect(report).toHaveLength(1);generated[branch]=report;
   const metadata=(await observer.query<{same:boolean;system:boolean}>("SELECT closed_at=private.business_day_fixed_cutoff($1,$2::date) same,closed_by IS NULL system FROM public.daily_closes WHERE branch_id=$1 AND business_date=$2::date",[branch,due[branch]])).rows[0];
   expect(metadata).toEqual({same:true,system:true});
   expect(await currentDate(branch)).toBe(await state(branch));
   expect(await revision(branch)).toBe(1);
   expect(await stagedBranch(observer,branch)).toMatchObject({success:false,error:'FISCAL_DAY_NOT_DUE'});
  }
  // One state-only recovery without rewriting the original closure.
  await observer.query('UPDATE public.business_day_state SET business_date=$2::date,started_at=private.business_day_fixed_cutoff($1,$2::date-1) WHERE branch_id=$1',[ids.branchA,due[ids.branchA]]);
  const recovered=await stagedBranch(observer,ids.branchA);
  expect(recovered,JSON.stringify(recovered)).toMatchObject({success:true,kind:'state_recovery',business_date:due[ids.branchA]});
  expect(await revision(ids.branchA)).toBe(2);expect(await revision(ids.branchB)).toBe(1);
  expect(await saved(observer,ids.branchA,due[ids.branchA])).toEqual(generated[ids.branchA]);
  expect(await saved(observer,ids.branchB,due[ids.branchB])).toEqual(generated[ids.branchB]);
  expect(await Promise.all([saved(observer,ids.branchA,old[ids.branchA]),saved(observer,ids.branchB,old[ids.branchB])])).toEqual(originals);
  // Sealed lagging operational state is refused rather than silently skipped.
  await observer.query('BEGIN');
  try{
   await observer.query('UPDATE public.business_day_state SET business_date=$2::date WHERE branch_id=$1',[ids.branchA,old[ids.branchA]]);
   expect(await stagedBranch(observer,ids.branchA)).toMatchObject({success:false,error:'FISCAL_SEALED_STATE_REVIEW'});
  }finally{await observer.query('ROLLBACK');}
  expect(await revision(ids.branchA)).toBe(2);
  // Inject a final revision persistence failure after the state-only mutation:
  // the staged function's exception block must roll back state and revision.
  await observer.query('BEGIN');
  try{
   await observer.query('UPDATE public.business_day_state SET business_date=$2::date,started_at=private.business_day_fixed_cutoff($1,$2::date-1) WHERE branch_id=$1',[ids.branchA,due[ids.branchA]]);
   await observer.query(`CREATE FUNCTION private.qa_stage_revision_failure() RETURNS trigger LANGUAGE plpgsql AS $qa_failure$ BEGIN RAISE EXCEPTION 'QA final revision failure'; END; $qa_failure$;
    CREATE TRIGGER qa_stage_revision_failure BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_stage_revision_failure();`);
   expect(await stagedBranch(observer,ids.branchA)).toMatchObject({success:false,error:'FISCAL_SCHEDULER_WRITE_FAILED'});
   expect(await state(ids.branchA)).toBe(due[ids.branchA]);expect(await revision(ids.branchA)).toBe(2);
   expect(await saved(observer,ids.branchA,due[ids.branchA])).toEqual(generated[ids.branchA]);
  }finally{await observer.query('ROLLBACK');}
 },30000);
 it('actual branch treasury writers preserve inactive behavior and share the staged fence only in owned QA',async()=>{
  type TreasuryResult={success?:boolean;error?:string;detail?:string;transaction_id?:string;reference_number?:string};
  async function cash(branch:string){
   return (await observer.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[branch])).rows[0].id;
  }
  async function write(db:pg.Client,branch:string,account:string,kind:'deposit'|'withdrawal',amount:number){
   const r=await runAsPersist(db,ids.users.super_admin,`SELECT public.process_treasury_${kind}($1,$2,$3,'QA staged branch cash') r`,[branch,account,amount]);
   expect(r.error).toBeUndefined();return r.rows[0].r as TreasuryResult;
  }
  async function posted(id:string|undefined){
   return (await observer.query<{n:number}>('SELECT count(*)::int n FROM public.treasury_transactions WHERE id=$1',[id])).rows[0].n;
  }
  const ca=await cash(ids.branchA),cb=await cash(ids.branchB),ra=await revision(ids.branchA),rb=await revision(ids.branchB);
  await a.query('BEGIN');const inactive=await write(a,ids.branchA,ca,'deposit',100);expect(inactive.success,JSON.stringify(inactive)).toBe(true);await a.query('COMMIT');
  expect(await posted(inactive.transaction_id)).toBe(1);expect(await revision(ids.branchA)).toBe(ra);
  async function nextTreasury(){
   return Number((await observer.query<{next_value:string}>("SELECT next_value::text FROM public.document_sequences WHERE seq_type='treasury'")).rows[0].next_value);
  }
  // Actual installed allocator contract: one transactionally updated family
  // counter, no organization or branch selector in the treasury call.
  const allocator=(await observer.query<{definition:string}>("SELECT pg_get_functiondef('public.next_document_number(text)'::regprocedure) definition")).rows[0].definition;
  expect(allocator).toMatch(/UPDATE\s+public\.document_sequences/i);
  expect(allocator).toMatch(/WHERE\s+seq_type\s*=\s*p_type/i);
  const numberAcl=(await observer.query("SELECT has_function_privilege('authenticated','public.next_document_number(text)','EXECUTE') auth,has_function_privilege('anon','public.next_document_number(text)','EXECUTE') anon")).rows[0];
  expect(numberAcl).toEqual({auth:false,anon:false});
  async function contendedDeposit(){
   const beforeNumber=await nextTreasury();
   await a.query('BEGIN');const pending=await write(a,ids.branchA,ca,'deposit',20);expect(pending.success,JSON.stringify(pending)).toBe(true);
   expect(await nextTreasury()).toBe(beforeNumber); // uncommitted allocation not visible
   expect(pending.reference_number).toBeTruthy();
   // Selected-branch A fiscal scope itself does not lock branch B.
   await observer.query('BEGIN');
   try{expect((await observer.query('SELECT branch_id FROM private.fiscal_period_registry WHERE branch_id=$1 FOR UPDATE NOWAIT',[ids.branchB])).rows).toHaveLength(1);}
   finally{await observer.query('ROLLBACK');}
   await b.query('BEGIN');await b.query("SET LOCAL lock_timeout='5s'");
   const pidA=(await a.query<{pid:number}>('SELECT pg_backend_pid() pid')).rows[0].pid;
   const pidB=(await b.query<{pid:number}>('SELECT pg_backend_pid() pid')).rows[0].pid;
   const waiting=write(b,ids.branchB,cb,'deposit',30);
   let relations:string[]=[];
   try{
    let blocked=false;
    for(let i=0;i<60;i++){
     const r=(await observer.query<{blocked:boolean}>('SELECT $1::int=ANY(pg_blocking_pids($2::int)) blocked',[pidA,pidB])).rows[0];
     if(r.blocked){blocked=true;relations=(await observer.query<{relation:string}>("SELECT COALESCE(c.relname,'waiting:'||l.locktype) relation FROM pg_locks l LEFT JOIN pg_class c ON c.oid=l.relation WHERE l.pid=$1 AND (l.locktype='tuple' OR NOT l.granted) ORDER BY relation",[pidB])).rows.map(x=>x.relation);break;}
     await new Promise(resolve=>setTimeout(resolve,25));
    }
    expect(blocked,'native branch B currently waits behind branch A').toBe(true);
    console.info('QA_TREASURY_EXISTING_WAIT_RELATION',JSON.stringify(relations));
    await a.query('ROLLBACK');
    const second=await waiting;expect(second.success,JSON.stringify(second)).toBe(true);await b.query('COMMIT');
    expect(await posted(pending.transaction_id)).toBe(0);expect(await posted(second.transaction_id)).toBe(1);
    expect(second.reference_number).toBe(pending.reference_number); // rollback frees number, no committed duplicate
    expect(await nextTreasury()).toBe(beforeNumber+1);
    return relations;
   }finally{await a.query('ROLLBACK').catch(()=>{});await waiting.catch(()=>{});await b.query('ROLLBACK').catch(()=>{});}
  }
  // Baseline test: the hard-false writer is already serialized by a shared
  // canonical resource. Independent committed branch writes remain a P0.
  const baselineRelations=await contendedDeposit();
  expect(baselineRelations.length).toBeGreaterThan(0);expect(baselineRelations).not.toContain('fiscal_period_registry');
  expect(await revision(ids.branchA)).toBe(ra);expect(await revision(ids.branchB)).toBe(rb);
  // Only the disposable owned CI database may substitute the readiness function.
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_treasury_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  const today=await currentDate(ids.branchA);expect(today).toBeTruthy();
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[ids.branchA,today]);
  const blocked=await write(a,ids.branchA,ca,'deposit',10);expect(blocked).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(blocked.detail).toContain('FISCAL_PERIOD_SEALED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[ids.branchA]);
  const unknown=await write(a,ids.branchA,ca,'deposit',10);expect(unknown).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(unknown.detail).toContain('FISCAL_EFFECTIVE_DATE_UNKNOWN');await a.query('ROLLBACK');
  expect(await revision(ids.branchA)).toBe(ra);
  const enabledRelations=await contendedDeposit();
  expect(enabledRelations).toEqual(baselineRelations);
  expect(await revision(ids.branchA)).toBe(ra);expect(await revision(ids.branchB)).toBe(rb+1);
  await a.query('BEGIN');const paid=await write(a,ids.branchA,ca,'deposit',20);expect(paid.success,JSON.stringify(paid)).toBe(true);await a.query('COMMIT');
  await a.query('BEGIN');const withdrawn=await write(a,ids.branchA,ca,'withdrawal',5);expect(withdrawn.success,JSON.stringify(withdrawn)).toBe(true);await a.query('COMMIT');
  expect(await revision(ids.branchA)).toBe(ra+2);
  expect(paid.reference_number).toBeTruthy();expect(withdrawn.reference_number).toBeTruthy();
  expect(paid.reference_number).not.toBe(withdrawn.reference_number);
  const rows=(await observer.query('SELECT transaction_type,amount::float8 amount FROM public.treasury_transactions WHERE id=ANY($1::uuid[]) ORDER BY transaction_type',[[paid.transaction_id,withdrawn.transaction_id]])).rows;
  expect(rows).toEqual([{transaction_type:'deposit',amount:20},{transaction_type:'withdrawal',amount:5}]);
  for(const id of [paid.transaction_id,withdrawn.transaction_id]){
   const journal=(await observer.query<{n:number;debit:number;credit:number}>(`SELECT count(DISTINCT j.id)::int n,COALESCE(sum(l.debit),0)::float8 debit,COALESCE(sum(l.credit),0)::float8 credit FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id WHERE j.reference_id=$1`,[id])).rows[0];
   expect(journal.n).toBe(1);expect(journal.debit).toBe(journal.credit);expect(journal.debit).toBeGreaterThan(0);
  }
 },30000);
 it('actual branch-funded expense and same-date reversal respect staged source provenance',async()=>{
  type ExpenseResult={success?:boolean;error?:string;detail?:string;expense_id?:string;already_posted?:boolean;already_reversed?:boolean;affects_shift_cash?:boolean};
  const branch=ids.branchB,shift=ids.shiftB;
  const cash=(await observer.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[branch])).rows[0].id;
  const expenseAccount=(await observer.query<{id:string}>("SELECT id FROM public.chart_of_accounts WHERE branch_id=$1 AND account_type='expense' AND is_active LIMIT 1",[branch])).rows[0].id;
  const date=await currentDate(branch);expect(date).toBeTruthy();
  async function post(db:pg.Client,key:string,day:string|null=date){
   const r=await runAsPersist(db,ids.users.super_admin,"SELECT public.post_shift_expense($1,$2,$3,'supplies','QA fiscal expense',10,'cash',$4,$5,$6::date,'QA staged expense') r",[key,branch,shift,expenseAccount,cash,day]);
   expect(r.error).toBeUndefined();return r.rows[0].r as ExpenseResult;
  }
  async function reverse(db:pg.Client,id:string){
   const r=await runAsPersist(db,ids.users.super_admin,"SELECT public.reverse_shift_expense($1,'QA staged reversal') r",[id]);expect(r.error).toBeUndefined();return r.rows[0].r as ExpenseResult;
  }
  async function drawer(){return Number((await observer.query<{amount:string}>('SELECT public._compute_shift_expected_cash($1)::text amount',[shift])).rows[0].amount);}
  const rb=await revision(branch),ra=await revision(ids.branchA),opening=await drawer();
  // Both actual canonical operations must retain their ordinary behavior while
  // the expense-specific readiness predicate is installed hard false.
  await a.query('BEGIN');const inactive=await post(a,randomUUID());expect(inactive).toMatchObject({success:true,already_posted:false,affects_shift_cash:true});await a.query('COMMIT');
  expect(await drawer()).toBeCloseTo(opening-10,2);
  await a.query('BEGIN');expect(await reverse(a,inactive.expense_id!)).toMatchObject({success:true,already_reversed:false});await a.query('COMMIT');
  expect(await drawer()).toBeCloseTo(opening,2);expect(await revision(branch)).toBe(rb);
  // Only owned CI substitutes the expense readiness function.
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_expense_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await a.query('BEGIN');const unknown=await reverse(a,inactive.expense_id!);expect(unknown).toMatchObject({success:false,error:'EXPENSE_REVERSAL_FAILED'});expect(unknown.detail).toContain('FISCAL_EXPENSE_SOURCE_UNKNOWN');await a.query('ROLLBACK');
  await a.query('BEGIN');const oldPost=await post(a,randomUUID(),old[branch]);expect(oldPost).toMatchObject({success:false,error:'EXPENSE_POST_FAILED'});expect(oldPost.detail).toContain('FISCAL_EXPENSE_DATE_UNRESOLVED');await a.query('ROLLBACK');
  await a.query('BEGIN');const pending=await post(a,randomUUID());expect(pending.success,JSON.stringify(pending)).toBe(true);await a.query('ROLLBACK');
  expect((await observer.query<{n:number}>('SELECT count(*)::int n FROM public.expenses WHERE id=$1',[pending.expense_id])).rows[0].n).toBe(0);
  expect(await revision(branch)).toBe(rb);expect(await drawer()).toBeCloseTo(opening,2);
  const key=randomUUID();await a.query('BEGIN');const paid=await post(a,key);expect(paid).toMatchObject({success:true,already_posted:false,affects_shift_cash:true});await a.query('COMMIT');
  expect(await drawer()).toBeCloseTo(opening-10,2);expect(await revision(branch)).toBe(rb+1);
  const proof=(await observer.query('SELECT branch_id,effective_date::text effective_date,treasury_account_id,shift_id FROM private.fiscal_expense_source WHERE expense_id=$1',[paid.expense_id])).rows;
  expect(proof).toEqual([{branch_id:branch,effective_date:date,treasury_account_id:cash,shift_id:shift}]);
  await a.query('BEGIN');expect(await post(a,key)).toMatchObject({success:true,already_posted:true,expense_id:paid.expense_id});await a.query('COMMIT');
  expect(await revision(branch)).toBe(rb+1);
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[branch,date]);const refused=await reverse(a,paid.expense_id!);expect(refused).toMatchObject({success:false,error:'EXPENSE_REVERSAL_FAILED'});expect(refused.detail).toContain('FISCAL_PERIOD_SEALED');await a.query('ROLLBACK');
  expect(await drawer()).toBeCloseTo(opening-10,2);expect(await revision(branch)).toBe(rb+1);
  await a.query('BEGIN');expect(await reverse(a,paid.expense_id!)).toMatchObject({success:true,already_reversed:false});await a.query('COMMIT');
  await a.query('BEGIN');expect(await reverse(a,paid.expense_id!)).toMatchObject({success:true,already_reversed:true});await a.query('COMMIT');
  expect(await revision(branch)).toBe(rb+2);expect(await revision(ids.branchA)).toBe(ra);expect(await drawer()).toBeCloseTo(opening,2);
  expect((await observer.query('SELECT status FROM public.expenses WHERE id=$1',[paid.expense_id])).rows).toEqual([{status:'voided'}]);
  const journals=(await observer.query("SELECT reference_type FROM public.journal_entries WHERE reference_id=$1 ORDER BY reference_type",[paid.expense_id])).rows;
  expect(journals).toEqual([{reference_type:'expense'},{reference_type:'expense_reversal'}]);
 },30000);
 it('actual branch-to-branch transfer uses ordered distinct fiscal scopes and immutable provenance',async()=>{
  type TransferResult={success?:boolean;error?:string;detail?:string;transaction_id?:string};
  const organization=org[ids.branchA];
  const sibling=(await observer.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES('QA fiscal transfer sibling',$1) RETURNING id",[organization])).rows[0].id;
  await observer.query('SELECT public.seed_account_mappings($1)',[sibling]);await observer.query('SELECT public.seed_treasury_accounts($1)',[sibling]);
  // Branch fixture creation does not provision branch_settings implicitly.
  // Match seedRlsFixture's explicit settings row, rather than UPDATE zero rows.
  await observer.query("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time',((now()-interval '30 minutes') AT TIME ZONE 'Africa/Cairo')::time,((now()-interval '30 minutes') AT TIME ZONE 'Africa/Cairo')::time) ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[sibling]);
  const siblingDate=(await observer.query<{d:string}>('SELECT private.current_fixed_business_date($1,now())::text d',[sibling])).rows[0].d;
  await observer.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at)
    VALUES($1,$2::date,($2::date+(SELECT business_day_start FROM public.branch_settings WHERE branch_id=$1)) AT TIME ZONE 'Africa/Cairo',now())
    ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[sibling,siblingDate]);
  await observer.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,sealed_through,first_period_start,evidence_revision) VALUES($1,$2,$3::date-1,$3,0)',[sibling,organization,siblingDate]);
  expect((await observer.query<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[organization,sibling])).rows[0].d).toBe(siblingDate);
  expect(await currentDate(ids.branchA)).toBeTruthy();
  async function cash(branch:string){
   return (await observer.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[branch])).rows[0].id;
  }
  const ca=await cash(ids.branchA),cb=await cash(ids.branchB),cc=await cash(sibling);
  async function transfer(db:pg.Client,from:string,to:string,amount:number){
   const r=await runAsPersist(db,ids.users.super_admin,"SELECT public.process_treasury_transfer_v2($1,$2,$3,'QA staged transfer') r",[from,to,amount]);
   expect(r.error).toBeUndefined();return r.rows[0].r as TransferResult;
  }
  const ra=await revision(ids.branchA),rb=await revision(ids.branchB);
  await a.query('BEGIN');const inactive=await transfer(a,ca,ids.treasuryBankA,5);expect(inactive.success,JSON.stringify(inactive)).toBe(true);await a.query('COMMIT');
  expect(await revision(ids.branchA)).toBe(ra);expect(await revision(sibling)).toBe(0);
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_transfer_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await a.query('BEGIN');const cross=await transfer(a,ca,cb,1);expect(cross).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(cross.detail).toContain('FISCAL_TRANSFER_SCOPE_UNSUPPORTED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[sibling,siblingDate]);
  const old=await transfer(a,ca,cc,1);expect(old).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(old.detail).toContain('FISCAL_PERIOD_SEALED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[sibling]);
  const unknown=await transfer(a,ca,cc,1);expect(unknown).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(unknown.detail).toContain('FISCAL_EFFECTIVE_DATE_UNKNOWN');await a.query('ROLLBACK');
  expect(await revision(ids.branchA)).toBe(ra);expect(await revision(sibling)).toBe(0);
  await a.query('BEGIN');const same=await transfer(a,ca,ids.treasuryBankA,5);expect(same.success,JSON.stringify(same)).toBe(true);await a.query('COMMIT');
  expect(await revision(ids.branchA)).toBe(ra+1);
  await a.query('BEGIN');const pending=await transfer(a,ca,cc,10);expect(pending.success,JSON.stringify(pending)).toBe(true);
  await observer.query('BEGIN');try{expect((await observer.query('SELECT branch_id FROM private.fiscal_period_registry WHERE branch_id=$1 FOR UPDATE NOWAIT',[ids.branchB])).rows).toHaveLength(1);}finally{await observer.query('ROLLBACK');}
  await a.query('ROLLBACK');expect(await revision(ids.branchA)).toBe(ra+1);expect(await revision(sibling)).toBe(0);
  expect((await observer.query<{n:number}>('SELECT count(*)::int n FROM public.treasury_transactions WHERE id=$1',[pending.transaction_id])).rows[0].n).toBe(0);
  await a.query('BEGIN');const moved=await transfer(a,ca,cc,10);expect(moved.success,JSON.stringify(moved)).toBe(true);await a.query('COMMIT');
  expect(await revision(ids.branchA)).toBe(ra+2);expect(await revision(sibling)).toBe(1);expect(await revision(ids.branchB)).toBe(rb);
  const source=(await observer.query('SELECT from_branch_id,to_branch_id,branch_dates FROM private.fiscal_transfer_source WHERE transfer_id=$1',[moved.transaction_id])).rows;
  expect(source).toEqual([{from_branch_id:ids.branchA,to_branch_id:sibling,branch_dates:{[ids.branchA]:await currentDate(ids.branchA),[sibling]:siblingDate}}]);
  expect((await observer.query('SELECT from_branch_id,to_branch_id,amount::float8 amount FROM public.treasury_transactions WHERE id=$1',[moved.transaction_id])).rows).toEqual([{from_branch_id:ids.branchA,to_branch_id:sibling,amount:10}]);
  const journals=(await observer.query(`SELECT j.reference_type,sum(l.debit)::float8 debit,sum(l.credit)::float8 credit FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id WHERE j.reference_id=$1 GROUP BY j.reference_type ORDER BY j.reference_type`,[moved.transaction_id])).rows;
  expect(journals).toEqual([{reference_type:'treasury_transfer_in',debit:10,credit:10},{reference_type:'treasury_transfer_out',debit:10,credit:10}]);
  // This canonical transfer signature has no stable operation key. A repeated
  // request is NOT proven safe replay; never fabricate an idempotency success.
  expect((await observer.query<{definition:string}>("SELECT pg_get_function_identity_arguments('public.process_treasury_transfer_v2(uuid,uuid,numeric,text)'::regprocedure) definition")).rows[0].definition).not.toContain('idempotency');
 },30000);
 it('actual ordinary direct cash checkout and durable wrapper record exactly one staged source',async()=>{
  type SaleResult={success?:boolean;error?:string;detail?:string;sale_id?:string;idempotent_replay?:boolean};
  const branch=ids.branchB,shift=ids.shiftB,product=randomUUID(),unit=randomUUID();
  await observer.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[ids.whB,branch]);
  await observer.query('INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,$3,10,20,true)',[product,'QA staged sale product',branch]);
  await observer.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA staged unit','ready',$3,10,20,true)",[unit,'QA-STAGED-'+unit,branch]);
  await observer.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[product,unit]);
  await observer.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,10,10)',[unit,branch,ids.whB]);
  await attachRawComponentToUnit(observer,unit,branch,ids.whB,10,10);
  await observer.query('UPDATE public.settings SET tax_enabled=false,tax_rate=0');
  const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
  async function sale(db:pg.Client,invoice:string,key?:string){
   const tail=`p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
    p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,p_paid_amount := 20,
    p_payment_method := 'cash',p_status := 'completed',p_items := $4::jsonb,p_shift_id := $5,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL`;
   const r=await runAsPersist(db,ids.users.cashier_b,key?`SELECT public.process_sale_idempotent(p_client_operation_key := $6,${tail}) r`:`SELECT public.process_sale(${tail}) r`,key?[invoice,branch,ids.whB,items,shift,key]:[invoice,branch,ids.whB,items,shift]);
   expect(r.error).toBeUndefined();return r.rows[0].r as SaleResult;
  }
  async function qty(){
   return Number((await observer.query<{q:string}>('SELECT COALESCE(sum(quantity),0)::text q FROM public.inventory_unit_batches WHERE unit_id=$1 AND warehouse_id=$2',[unit,ids.whB])).rows[0].q);
  }
  const ra=await revision(ids.branchA),rb=await revision(branch),date=await currentDate(branch);expect(date).toBeTruthy();
  await a.query('BEGIN');const inactive=await sale(a,'QA-SALE-INACTIVE-'+randomUUID());expect(inactive.success,JSON.stringify(inactive)).toBe(true);await a.query('COMMIT');
  expect(await qty()).toBe(9);expect(await revision(branch)).toBe(rb);
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_sale_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[branch,date]);
  const oldSale=await sale(a,'QA-SEALED-'+randomUUID());expect(oldSale).toMatchObject({success:false,error:'FISCAL_SALE_ADMISSION_FAILED'});expect(oldSale.detail).toContain('FISCAL_PERIOD_SEALED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[branch]);
  const unknown=await sale(a,'QA-UNKNOWN-'+randomUUID());expect(unknown).toMatchObject({success:false,error:'FISCAL_SALE_ADMISSION_FAILED'});expect(unknown.detail).toContain('FISCAL_EFFECTIVE_DATE_UNKNOWN');await a.query('ROLLBACK');
  expect(await qty()).toBe(9);expect(await revision(branch)).toBe(rb);
  await a.query('BEGIN');const pending=await sale(a,'QA-PENDING-'+randomUUID());expect(pending.success,JSON.stringify(pending)).toBe(true);await a.query('ROLLBACK');
  expect(await qty()).toBe(9);expect(await revision(branch)).toBe(rb);
  expect((await observer.query<{n:number}>('SELECT count(*)::int n FROM public.sales WHERE id=$1',[pending.sale_id])).rows[0].n).toBe(0);
  await a.query('BEGIN');const direct=await sale(a,'QA-DIRECT-'+randomUUID());expect(direct.success,JSON.stringify(direct)).toBe(true);await a.query('COMMIT');
  expect(await qty()).toBe(8);expect(await revision(branch)).toBe(rb+1);
  const invoice='QA-WRAPPED-'+randomUUID(),key=randomUUID();await a.query('BEGIN');const wrapped=await sale(a,invoice,key);expect(wrapped).toMatchObject({success:true,idempotent_replay:false});await a.query('COMMIT');
  await a.query('BEGIN');expect(await sale(a,invoice,key)).toMatchObject({success:true,idempotent_replay:true,sale_id:wrapped.sale_id});await a.query('COMMIT');
  expect(await qty()).toBe(7);expect(await revision(branch)).toBe(rb+2);expect(await revision(ids.branchA)).toBe(ra);
  for(const id of [direct.sale_id,wrapped.sale_id]){
   expect((await observer.query('SELECT branch_id,shift_id,effective_date::text effective_date FROM private.fiscal_sale_source WHERE sale_id=$1',[id])).rows).toEqual([{branch_id:branch,shift_id:shift,effective_date:date}]);
   expect((await observer.query('SELECT payment_method,paid_amount::float8 paid FROM public.sales WHERE id=$1',[id])).rows).toEqual([{payment_method:'cash',paid:20}]);
   expect((await observer.query("SELECT payment_method,amount::float8 amount FROM public.shift_operations WHERE reference_id=$1 AND reference_type='sale' AND shift_id=$2",[id,shift])).rows).toEqual([{payment_method:'cash',amount:20}]);
   expect((await observer.query<{n:number}>("SELECT count(*)::int n FROM public.journal_entries WHERE reference_id=$1 AND reference_type='sale'",[id])).rows[0].n).toBe(1);
  }
  expect((await observer.query<{n:number}>('SELECT count(*)::int n FROM private.fiscal_sale_source WHERE sale_id=$1',[inactive.sale_id])).rows[0].n).toBe(0);
  // Ordinary same-day cash refund uses the exact immutable source from the
  // preceding actual sale. Fixture permissions are confined to this disposable DB.
  type RefundResult={success?:boolean;error?:string;detail?:string;refunded_amount?:number;fully_refunded?:boolean};
  const original=(await observer.query('SELECT * FROM private.fiscal_sale_source WHERE sale_id=$1',[direct.sale_id])).rows;
  const oldReports=(await observer.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[branch])).rows;
  const getItem=async(id:string)=>(await observer.query<{id:string}>('SELECT id FROM public.sale_items WHERE sale_id=$1',[id])).rows[0].id;
  const directId=direct.sale_id!,inactiveId=inactive.sale_id!,item=await getItem(directId),oldItem=await getItem(inactiveId);
  const reason='QA staged normal refund';
  async function refund(db:pg.Client,id=directId,line=item){
   const r=await runAsPersist(db,ids.users.cashier_b,'SELECT public.process_refund($1,$2::jsonb,$3) r',[id,JSON.stringify([{sale_item_id:line,quantity:1}]),reason]);
   expect(r.error).toBeUndefined();return r.rows[0].r as RefundResult;
  }
  expect((await observer.query<{ready:boolean}>('SELECT private.fiscal_refund_stage_ready($1) ready',[org[branch]])).rows[0].ready).toBe(false);
  await a.query('BEGIN');expect(await refund(a)).toMatchObject({success:false,error:'NOT_ALLOWED'});await a.query('ROLLBACK');
  await observer.query("UPDATE public.roles SET permissions=COALESCE(permissions,'[]'::jsonb)||'[\"sales.refund.create\"]'::jsonb WHERE role='cashier' AND NOT COALESCE(permissions,'[]'::jsonb) ? 'sales.refund.create'");
  // runAsPersist uses transaction-local identity and role; verify that the
  // requested actor is actually effective in the same transaction.
  await a.query('BEGIN');
  const permissions=await runAsPersist(a,ids.users.cashier_b,"SELECT auth.uid() actor,public.can_permission('sales.refund.create') initiate,public.can_permission('refunds.approve') approve");
  expect(permissions.error).toBeUndefined();expect(permissions.rows[0]).toEqual({actor:ids.users.cashier_b,initiate:true,approve:false});
  await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await refund(a)).toMatchObject({success:false,error:'APPROVAL_REQUIRED'});await a.query('ROLLBACK');
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_refund_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await a.query('BEGIN');const missing=await refund(a,inactiveId,oldItem);expect(missing).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(missing.detail).toContain('FISCAL_REFUND_SOURCE_UNKNOWN');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[branch,date]);
  const sealed=await refund(a);expect(sealed).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(sealed.detail).toContain('FISCAL_PERIOD_SEALED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[branch]);
  const noDay=await refund(a);expect(noDay).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(noDay.detail).toContain('FISCAL_EFFECTIVE_DATE_UNKNOWN');await a.query('ROLLBACK');
  expect(await qty()).toBe(7);expect(await revision(branch)).toBe(rb+2);
  await a.query('BEGIN');expect(await refund(a)).toMatchObject({success:false,error:'APPROVAL_REQUIRED'});await a.query('ROLLBACK');
  const inv=(await observer.query<{invoice_number:string}>('SELECT invoice_number FROM public.sales WHERE id=$1',[directId])).rows[0].invoice_number;
  await a.query('BEGIN');
  const request=await runAsPersist(a,ids.users.cashier_b,'SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) r',['refund','sale',directId,JSON.stringify({items:[{sale_item_id:item,quantity:1}],reason,refund_total:20,invoice_number:inv}),reason]);
  expect(request.error).toBeUndefined();expect(request.rows[0].r).toMatchObject({success:true});
  const approval=(request.rows[0].r as {request_id:string}).request_id;
  const decision=await runAsPersist(a,ids.users.super_admin,'SELECT public.decide_manager_approval($1,true,$2) r',[approval,'QA independent approval']);
  expect(decision.error).toBeUndefined();expect(decision.rows[0].r).toMatchObject({success:true,status:'approved'});await a.query('COMMIT');
  await a.query('BEGIN');
  await a.query(`CREATE FUNCTION private.qa_refund_stage_touch_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_REFUND_STAGE_TOUCH_FAILED'; END;$q$;
    CREATE TRIGGER qa_refund_stage_touch_failure BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_refund_stage_touch_failure();`);
  const fault=await refund(a);expect(fault).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(fault.detail).toContain('QA_REFUND_STAGE_TOUCH_FAILED');
  expect((await a.query('SELECT status FROM public.approval_requests WHERE id=$1',[approval])).rows[0].status).toBe('approved');
  expect((await a.query('SELECT refunded_quantity::float8 qty FROM public.sale_items WHERE id=$1',[item])).rows[0].qty).toBe(0);
  await a.query('ROLLBACK');
  expect(await revision(branch)).toBe(rb+2);expect(await qty()).toBe(7);
  await a.query('BEGIN');const pendingRefund=await refund(a);expect(pendingRefund,JSON.stringify(pendingRefund)).toMatchObject({success:true,refunded_amount:20,fully_refunded:true});
  await observer.query('BEGIN');try{expect((await observer.query('SELECT branch_id FROM private.fiscal_period_registry WHERE branch_id=$1 FOR UPDATE NOWAIT',[ids.branchA])).rows).toHaveLength(1);}finally{await observer.query('ROLLBACK');}
  await a.query('ROLLBACK');
  expect(await qty()).toBe(7);expect(await revision(branch)).toBe(rb+2);
  expect((await observer.query('SELECT status FROM public.approval_requests WHERE id=$1',[approval])).rows[0].status).toBe('approved');
  await a.query('BEGIN');const done=await refund(a);expect(done,JSON.stringify(done)).toMatchObject({success:true,refunded_amount:20,fully_refunded:true});await a.query('COMMIT');
  expect((await observer.query('SELECT status FROM public.approval_requests WHERE id=$1',[approval])).rows[0].status).toBe('consumed');
  expect((await observer.query('SELECT status,refunded_amount::float8 amount FROM public.sales WHERE id=$1',[directId])).rows).toEqual([{status:'returned',amount:20}]);
  expect((await observer.query("SELECT payment_method,amount::float8 amount FROM public.shift_operations WHERE reference_id=$1 AND reference_type='refund' AND shift_id=$2",[directId,shift])).rows).toEqual([{payment_method:'cash',amount:20}]);
  expect(await qty()).toBe(8);expect(await revision(branch)).toBe(rb+3);expect(await revision(ids.branchA)).toBe(ra);
  const refundJournal=(await observer.query<{n:number;debit:number;credit:number}>(`SELECT count(DISTINCT j.id)::int n,COALESCE(sum(l.debit),0)::float8 debit,COALESCE(sum(l.credit),0)::float8 credit
   FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id
   WHERE j.branch_id=$1 AND j.reference_type='refund' AND j.reference_number=$2`,[branch,inv])).rows[0];
  expect(refundJournal.n).toBe(1);expect(refundJournal.debit).toBeGreaterThanOrEqual(20);expect(refundJournal.credit).toBe(refundJournal.debit);
  await a.query('BEGIN');expect(await refund(a)).toMatchObject({success:false,error:'ALREADY_RETURNED'});await a.query('ROLLBACK');
  expect(await qty()).toBe(8);expect(await revision(branch)).toBe(rb+3);
  expect((await observer.query('SELECT * FROM private.fiscal_sale_source WHERE sale_id=$1',[directId])).rows).toEqual(original);
  expect((await observer.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[branch])).rows).toEqual(oldReports);
  // The split route settles actual tender rows using its existing single
  // inventory core, not the ordinary cash receipt. Its own stage stays false
  // until this disposable fixture enables it.
  const tender=JSON.stringify([{payment_method:'cash',amount:5},{payment_method:'card',amount:15}]);
  async function split(db:pg.Client,invoice:string,key?:string,payments=tender){
   const tail=`p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
    p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,p_payments := $4::jsonb,
    p_status := 'completed',p_items := $5::jsonb,p_shift_id := $6,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL`;
   const r=await runAsPersist(db,ids.users.cashier_b,key?`SELECT public.process_sale_split_idempotent(p_client_operation_key := $7,${tail}) r`:`SELECT public.process_sale_split(${tail}) r`,
    key?[invoice,branch,ids.whB,payments,items,shift,key]:[invoice,branch,ids.whB,payments,items,shift]);
   expect(r.error).toBeUndefined();return r.rows[0].r as SaleResult;
  }
  expect((await observer.query<{ready:boolean}>('SELECT private.fiscal_split_sale_stage_ready($1) ready',[org[branch]])).rows[0].ready).toBe(false);
  await a.query('BEGIN');const inactiveSplit=await split(a,'QA-SPLIT-INACTIVE-'+randomUUID());expect(inactiveSplit.success,JSON.stringify(inactiveSplit)).toBe(true);await a.query('COMMIT');
  expect(await qty()).toBe(7);expect(await revision(branch)).toBe(rb+3);
  expect((await observer.query('SELECT sale_id FROM private.fiscal_split_sale_source WHERE sale_id=$1',[inactiveSplit.sale_id])).rows).toHaveLength(0);
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_split_sale_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[branch,date]);
  const sealedSplit=await split(a,'QA-SPLIT-SEALED-'+randomUUID());expect(sealedSplit).toMatchObject({success:false,error:'FISCAL_SPLIT_ADMISSION_FAILED'});expect(sealedSplit.detail).toContain('FISCAL_PERIOD_SEALED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[branch]);
  const unknownSplit=await split(a,'QA-SPLIT-UNKNOWN-'+randomUUID(),randomUUID());expect(unknownSplit).toMatchObject({success:false,error:'FISCAL_SPLIT_ADMISSION_FAILED'});expect(unknownSplit.detail).toContain('FISCAL_EFFECTIVE_DATE_UNKNOWN');await a.query('ROLLBACK');
  await a.query('BEGIN');const invalidSplit=await split(a,'QA-SPLIT-INVALID-'+randomUUID(),undefined,JSON.stringify([{payment_method:'cash',amount:5},{payment_method:'card',amount:4}]));
  expect(invalidSplit).toMatchObject({success:false,error:'SPLIT_PAYMENT_TOTAL_MISMATCH'});await a.query('ROLLBACK');
  expect(await qty()).toBe(7);expect(await revision(branch)).toBe(rb+3);
  await a.query('BEGIN');await a.query(`CREATE FUNCTION private.qa_split_stage_touch_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_SPLIT_STAGE_TOUCH_FAILED'; END;$q$;
    CREATE TRIGGER qa_split_stage_touch_failure BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_split_stage_touch_failure();`);
  const failedInvoice='QA-SPLIT-FAIL-'+randomUUID();
  const failedSplit=await split(a,failedInvoice,randomUUID());expect(failedSplit).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(failedSplit.detail).toContain('QA_SPLIT_STAGE_TOUCH_FAILED');
  expect((await a.query('SELECT id FROM public.sales WHERE branch_id=$1 AND invoice_number=$2',[branch,failedInvoice])).rows).toHaveLength(0);
  await a.query('ROLLBACK');expect(await qty()).toBe(7);expect(await revision(branch)).toBe(rb+3);
  await a.query('BEGIN');const pendingSplit=await split(a,'QA-SPLIT-ROLLBACK-'+randomUUID(),randomUUID());expect(pendingSplit.success,JSON.stringify(pendingSplit)).toBe(true);
  await observer.query('BEGIN');try{expect((await observer.query('SELECT branch_id FROM private.fiscal_period_registry WHERE branch_id=$1 FOR UPDATE NOWAIT',[ids.branchA])).rows).toHaveLength(1);}finally{await observer.query('ROLLBACK');}
  await a.query('ROLLBACK');expect(await qty()).toBe(7);expect(await revision(branch)).toBe(rb+3);
  expect((await observer.query('SELECT sale_id FROM private.fiscal_split_sale_source WHERE sale_id=$1',[pendingSplit.sale_id])).rows).toHaveLength(0);
  await a.query('BEGIN');const directSplit=await split(a,'QA-SPLIT-DIRECT-'+randomUUID());expect(directSplit.success,JSON.stringify(directSplit)).toBe(true);await a.query('COMMIT');
  const splitKey=randomUUID(),splitInvoice='QA-SPLIT-WRAPPED-'+randomUUID();
  await a.query('BEGIN');const wrappedSplit=await split(a,splitInvoice,splitKey);expect(wrappedSplit).toMatchObject({success:true,idempotent_replay:false});await a.query('COMMIT');
  await a.query('BEGIN');expect(await split(a,splitInvoice,splitKey)).toMatchObject({success:true,idempotent_replay:true,sale_id:wrappedSplit.sale_id});await a.query('COMMIT');
  expect(await qty()).toBe(5);expect(await revision(branch)).toBe(rb+5);expect(await revision(ids.branchA)).toBe(ra);
  for(const id of [directSplit.sale_id,wrappedSplit.sale_id]){
   expect((await observer.query('SELECT payment_method,paid_amount::float8 paid FROM public.sales WHERE id=$1',[id])).rows).toEqual([{payment_method:'split',paid:20}]);
   const actual=(await observer.query('SELECT id,payment_method,amount::float8 amount FROM public.sale_payments WHERE sale_id=$1 AND branch_id=$2 ORDER BY id',[id,branch])).rows;
   expect(actual.map(({payment_method,amount})=>({payment_method,amount})).sort((l,r)=>l.payment_method.localeCompare(r.payment_method))).toEqual([{payment_method:'card',amount:15},{payment_method:'cash',amount:5}]);
   expect((await observer.query('SELECT branch_id,shift_id,effective_date::text effective_date,tender_snapshot FROM private.fiscal_split_sale_source WHERE sale_id=$1',[id])).rows).toEqual([{branch_id:branch,shift_id:shift,effective_date:date,tender_snapshot:actual}]);
   expect((await observer.query("SELECT payment_method,amount::float8 amount FROM public.shift_operations WHERE reference_id=$1 AND reference_type='sale' AND shift_id=$2 ORDER BY payment_method",[id,shift])).rows).toEqual([{payment_method:'card',amount:15},{payment_method:'cash',amount:5}]);
   expect((await observer.query('SELECT sale_id FROM private.fiscal_sale_source WHERE sale_id=$1',[id])).rows).toHaveLength(0);
   const journal=(await observer.query<{n:number;debit:number;credit:number;cash:number;bank:number}>(`SELECT count(DISTINCT j.id)::int n,sum(l.debit)::float8 debit,sum(l.credit)::float8 credit,
     sum(CASE WHEN l.account_id=$2 THEN l.debit ELSE 0 END)::float8 cash,
     sum(CASE WHEN l.account_id=$3 THEN l.debit ELSE 0 END)::float8 bank
    FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id WHERE j.reference_id=$1 AND j.reference_type='sale'`,[id,ids.coaCashB,ids.coaBankB])).rows[0];
   expect(journal).toMatchObject({n:1,cash:5,bank:15});expect(journal.debit).toBe(journal.credit);
  }
  expect((await observer.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[branch])).rows).toEqual(oldReports);

  // Only the first, complete split refund has an unambiguous original tender allocation.
  const splitSale=directSplit.sale_id!,splitItem=await getItem(splitSale);
  const priorSplitSource=(await observer.query('SELECT * FROM private.fiscal_split_sale_source WHERE sale_id=$1',[splitSale])).rows;
  const oldSplitSale=inactiveSplit.sale_id!,oldSplitItem=await getItem(oldSplitSale),refundSplitReason='QA staged complete split refund';
  async function refundSplit(db:pg.Client,id=splitSale,line=splitItem,quantity=1){
   const r=await runAsPersist(db,ids.users.cashier_b,'SELECT public.process_refund($1,$2::jsonb,$3) r',[id,JSON.stringify([{sale_item_id:line,quantity}]),refundSplitReason]);
   expect(r.error).toBeUndefined();return r.rows[0].r as RefundResult;
  }
  async function noContext(db:pg.Client){expect((await db.query('SELECT sale_id FROM private.fiscal_split_refund_context')).rows).toHaveLength(0);}
  expect((await observer.query<{ready:boolean}>('SELECT private.fiscal_split_refund_stage_ready($1) ready',[org[branch]])).rows[0].ready).toBe(false);
  await a.query('BEGIN');const disabledRefund=await refundSplit(a);expect(disabledRefund).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(disabledRefund.detail).toContain('FISCAL_REFUND_SCOPE_UNSUPPORTED');await a.query('ROLLBACK');
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_split_refund_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await a.query('BEGIN');const missingSplit=await refundSplit(a,oldSplitSale,oldSplitItem);expect(missingSplit).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(missingSplit.detail).toContain('FISCAL_SPLIT_REFUND_SOURCE_UNKNOWN');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[branch,date]);
  const sealedRefund=await refundSplit(a);expect(sealedRefund).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(sealedRefund.detail).toContain('FISCAL_PERIOD_SEALED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[branch]);
  const unknownRefund=await refundSplit(a);expect(unknownRefund).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(unknownRefund.detail).toContain('FISCAL_EFFECTIVE_DATE_UNKNOWN');await a.query('ROLLBACK');
  await a.query('BEGIN');const partialRefund=await refundSplit(a,splitSale,splitItem,0.5);expect(partialRefund).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(partialRefund.detail).toContain('FISCAL_SPLIT_REFUND_SCOPE_UNSUPPORTED');await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await refundSplit(a)).toMatchObject({success:false,error:'APPROVAL_REQUIRED'});await noContext(a);await a.query('ROLLBACK');
  expect(await qty()).toBe(5);expect(await revision(branch)).toBe(rb+5);
  const splitInv=(await observer.query<{invoice_number:string}>('SELECT invoice_number FROM public.sales WHERE id=$1',[splitSale])).rows[0].invoice_number;
  await a.query('BEGIN');const splitRequest=await runAsPersist(a,ids.users.cashier_b,'SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) r',
   ['refund','sale',splitSale,JSON.stringify({items:[{sale_item_id:splitItem,quantity:1}],reason:refundSplitReason,refund_total:20,invoice_number:splitInv}),refundSplitReason]);
  expect(splitRequest.error).toBeUndefined();expect(splitRequest.rows[0].r).toMatchObject({success:true});
  const splitApproval=(splitRequest.rows[0].r as {request_id:string}).request_id;
  const splitDecision=await runAsPersist(a,ids.users.super_admin,'SELECT public.decide_manager_approval($1,true,$2) r',[splitApproval,'QA independent split approval']);
  expect(splitDecision.error).toBeUndefined();expect(splitDecision.rows[0].r).toMatchObject({success:true,status:'approved'});await a.query('COMMIT');
  await a.query('BEGIN');
  await a.query(`CREATE FUNCTION private.qa_split_refund_touch_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_SPLIT_REFUND_TOUCH_FAILED'; END;$q$;
    CREATE TRIGGER qa_split_refund_touch_failure BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_split_refund_touch_failure();`);
  const splitFault=await refundSplit(a);expect(splitFault).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(splitFault.detail).toContain('QA_SPLIT_REFUND_TOUCH_FAILED');
  expect((await a.query('SELECT status FROM public.approval_requests WHERE id=$1',[splitApproval])).rows[0].status).toBe('approved');
  expect((await a.query('SELECT refunded_quantity::float8 qty FROM public.sale_items WHERE id=$1',[splitItem])).rows[0].qty).toBe(0);
  expect((await a.query('SELECT refunded_amount::float8 amount FROM public.sale_payments WHERE sale_id=$1 ORDER BY payment_method',[splitSale])).rows).toEqual([{amount:0},{amount:0}]);
  await noContext(a);expect((await a.query("SELECT id FROM public.journal_entries WHERE branch_id=$1 AND reference_type='refund' AND reference_number=$2",[branch,splitInv])).rows).toHaveLength(0);
  await a.query('ROLLBACK');expect(await qty()).toBe(5);expect(await revision(branch)).toBe(rb+5);
  await a.query('BEGIN');const pendingSplitRefund=await refundSplit(a);expect(pendingSplitRefund,JSON.stringify(pendingSplitRefund)).toMatchObject({success:true,refunded_amount:20,fully_refunded:true,split_refund:true});
  await observer.query('BEGIN');try{expect((await observer.query('SELECT branch_id FROM private.fiscal_period_registry WHERE branch_id=$1 FOR UPDATE NOWAIT',[ids.branchA])).rows).toHaveLength(1);}finally{await observer.query('ROLLBACK');}
  await a.query('ROLLBACK');expect(await qty()).toBe(5);expect(await revision(branch)).toBe(rb+5);
  expect((await observer.query('SELECT status FROM public.approval_requests WHERE id=$1',[splitApproval])).rows[0].status).toBe('approved');
  expect((await observer.query('SELECT sale_id FROM private.fiscal_split_refund_source WHERE sale_id=$1',[splitSale])).rows).toHaveLength(0);
  await a.query('BEGIN');const committedSplitRefund=await refundSplit(a);expect(committedSplitRefund,JSON.stringify(committedSplitRefund)).toMatchObject({success:true,refunded_amount:20,fully_refunded:true,split_refund:true});await a.query('COMMIT');
  expect(await qty()).toBe(6);expect(await revision(branch)).toBe(rb+6);expect(await revision(ids.branchA)).toBe(ra);
  expect((await observer.query('SELECT status FROM public.approval_requests WHERE id=$1',[splitApproval])).rows[0].status).toBe('consumed');
  expect((await observer.query('SELECT status,refunded_amount::float8 amount FROM public.sales WHERE id=$1',[splitSale])).rows).toEqual([{status:'returned',amount:20}]);
  const expectedRefundTender=[{payment_method:'card',amount:15},{payment_method:'cash',amount:5}];
  expect((await observer.query('SELECT payment_method,refunded_amount::float8 amount FROM public.sale_payments WHERE sale_id=$1 ORDER BY payment_method',[splitSale])).rows).toEqual(expectedRefundTender);
  expect((await observer.query("SELECT payment_method,amount::float8 amount FROM public.shift_operations WHERE reference_type='refund' AND reference_id=$1 AND shift_id=$2 ORDER BY payment_method",[splitSale,shift])).rows).toEqual(expectedRefundTender);
  const reversal=(await observer.query<{id:string;debit:number;credit:number;cash:number;bank:number}>(`SELECT j.id,sum(l.debit)::float8 debit,sum(l.credit)::float8 credit,
    sum(CASE WHEN l.account_id=$3 THEN l.credit ELSE 0 END)::float8 cash,
    sum(CASE WHEN l.account_id=$4 THEN l.credit ELSE 0 END)::float8 bank
    FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id
    WHERE j.branch_id=$1 AND j.reference_type='refund' AND j.reference_number=$2 GROUP BY j.id`,[branch,splitInv,ids.coaCashB,ids.coaBankB])).rows;
  expect(reversal).toHaveLength(1);expect(reversal[0]).toMatchObject({cash:5,bank:15});expect(reversal[0].debit).toBe(reversal[0].credit);
  expect((await observer.query('SELECT branch_id,shift_id,effective_date::text effective_date,refund_journal_id,tender_snapshot FROM private.fiscal_split_refund_source WHERE sale_id=$1',[splitSale])).rows).toEqual([{branch_id:branch,shift_id:shift,effective_date:date,refund_journal_id:reversal[0].id,tender_snapshot:priorSplitSource[0].tender_snapshot}]);
  await noContext(observer);
  await a.query('BEGIN');expect(await refundSplit(a)).toMatchObject({success:false,error:'ALREADY_RETURNED'});await noContext(a);await a.query('ROLLBACK');
  expect(await qty()).toBe(6);expect(await revision(branch)).toBe(rb+6);
  expect((await observer.query('SELECT * FROM private.fiscal_split_sale_source WHERE sale_id=$1',[splitSale])).rows).toEqual(priorSplitSource);
  expect((await observer.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[branch])).rows).toEqual(oldReports);

  // Original separate approval is required for the first same-date cash-to-card
  // correction. Its stock facts and original sale source remain unchanged.
  const correctionSale=wrapped.sale_id!,correctionInvoice=invoice;
  const correctionOriginal=(await observer.query('SELECT * FROM private.fiscal_sale_source WHERE sale_id=$1',[correctionSale])).rows;
  async function correction(db:pg.Client,id=correctionSale,method='card'){
   const r=await runAsPersist(db,ids.users.cashier_b,"SELECT public.change_sale_payment_method($1,$2,'QA staged payment correction') r",[id,method]);
   expect(r.error).toBeUndefined();return r.rows[0].r as RefundResult;
  }
  async function correctionFacts(db:pg.Client){
   const header=(await db.query("SELECT payment_method,total::float8 total,paid_amount::float8 paid FROM public.sales WHERE id=$1",[correctionSale])).rows;
   const drawer=(await db.query("SELECT payment_method,amount::float8 amount FROM public.shift_operations WHERE reference_type='sale' AND reference_id=$1 AND shift_id=$2",[correctionSale,shift])).rows;
   const journal=(await db.query<{id:string;debit:number;credit:number;cash:number;bank:number}>(`SELECT j.id,sum(l.debit)::float8 debit,sum(l.credit)::float8 credit,
      sum(CASE WHEN l.account_id=$2 THEN l.debit ELSE 0 END)::float8 cash,
      sum(CASE WHEN l.account_id=$3 THEN l.debit ELSE 0 END)::float8 bank
      FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id
      WHERE j.reference_type='sale' AND j.reference_id=$1 GROUP BY j.id`,[correctionSale,ids.coaCashB,ids.coaBankB])).rows;
   return {header,drawer,journal};
  }
  const correctionBefore=await correctionFacts(observer);
  expect(correctionBefore.header).toEqual([{payment_method:'cash',total:20,paid:20}]);expect(correctionBefore.drawer).toEqual([{payment_method:'cash',amount:20}]);
  expect(correctionBefore.journal).toHaveLength(1);expect(correctionBefore.journal[0]).toMatchObject({cash:20,bank:0});
  expect(correctionBefore.journal[0].debit).toBe(correctionBefore.journal[0].credit);
  expect((await observer.query<{ready:boolean}>('SELECT private.fiscal_payment_correction_ready($1) ready',[org[branch]])).rows[0].ready).toBe(false);
  await a.query('BEGIN');const correctionPermission=await runAsPersist(a,ids.users.cashier_b,"SELECT auth.uid() actor,public.can_permission('approvals.override') override");
  expect(correctionPermission.error).toBeUndefined();expect(correctionPermission.rows[0]).toEqual({actor:ids.users.cashier_b,override:false});
  expect(await correction(a,correctionSale,'cash')).toMatchObject({success:true,unchanged:true});
  expect(await correction(a)).toMatchObject({success:false,error:'APPROVAL_REQUIRED'});await a.query('ROLLBACK');
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_payment_correction_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await a.query('BEGIN');const noSourceCorrection=await correction(a,inactive.sale_id!);expect(noSourceCorrection).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(noSourceCorrection.detail).toContain('FISCAL_PAYMENT_CORRECTION_SOURCE_UNKNOWN');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[branch,date]);
  const sealedCorrection=await correction(a);expect(sealedCorrection).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(sealedCorrection.detail).toContain('FISCAL_PERIOD_SEALED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[branch]);
  const unknownCorrection=await correction(a);expect(unknownCorrection).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(unknownCorrection.detail).toContain('FISCAL_EFFECTIVE_DATE_UNKNOWN');await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await correction(a,wrappedSplit.sale_id!)).toMatchObject({success:false,error:'SPLIT_PAYMENT_REQUIRES_ITEM_LEVEL_CORRECTION'});
  expect(await correction(a,correctionSale,'credit')).toMatchObject({success:false,error:'UNSUPPORTED_PAYMENT_METHOD'});
  expect(await correction(a,correctionSale,'cash')).toMatchObject({success:true,unchanged:true});
  expect(await correction(a)).toMatchObject({success:false,error:'APPROVAL_REQUIRED'});await a.query('ROLLBACK');
  expect(await correctionFacts(observer)).toEqual(correctionBefore);expect(await qty()).toBe(6);expect(await revision(branch)).toBe(rb+6);
  await a.query('BEGIN');const correctionRequest=await runAsPersist(a,ids.users.cashier_b,'SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) r',
   ['change_payment_method','sale',correctionSale,JSON.stringify({old_method:'cash',new_method:'card',invoice_number:correctionInvoice}),'QA staged payment correction']);
  expect(correctionRequest.error).toBeUndefined();expect(correctionRequest.rows[0].r).toMatchObject({success:true});
  const correctionApproval=(correctionRequest.rows[0].r as {request_id:string}).request_id;
  const correctionDecision=await runAsPersist(a,ids.users.super_admin,'SELECT public.decide_manager_approval($1,true,$2) r',[correctionApproval,'QA independent correction approval']);
  expect(correctionDecision.error).toBeUndefined();expect(correctionDecision.rows[0].r).toMatchObject({success:true,status:'approved'});await a.query('COMMIT');
  await a.query('BEGIN');await a.query(`CREATE FUNCTION private.qa_correction_touch_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_CORRECTION_TOUCH_FAILED'; END;$q$;
    CREATE TRIGGER qa_correction_touch_failure BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_correction_touch_failure();`);
  const correctionFault=await correction(a);expect(correctionFault).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(correctionFault.detail).toContain('QA_CORRECTION_TOUCH_FAILED');
  expect(await correctionFacts(a)).toEqual(correctionBefore);expect((await a.query('SELECT status FROM public.approval_requests WHERE id=$1',[correctionApproval])).rows[0].status).toBe('approved');
  await a.query('ROLLBACK');expect(await revision(branch)).toBe(rb+6);expect(await qty()).toBe(6);
  await a.query('BEGIN');const pendingCorrection=await correction(a);expect(pendingCorrection,JSON.stringify(pendingCorrection)).toMatchObject({success:true,old_method:'cash',payment_method:'card'});
  await observer.query('BEGIN');try{expect((await observer.query('SELECT branch_id FROM private.fiscal_period_registry WHERE branch_id=$1 FOR UPDATE NOWAIT',[ids.branchA])).rows).toHaveLength(1);}finally{await observer.query('ROLLBACK');}
  await a.query('ROLLBACK');expect(await correctionFacts(observer)).toEqual(correctionBefore);expect(await revision(branch)).toBe(rb+6);
  expect((await observer.query('SELECT status FROM public.approval_requests WHERE id=$1',[correctionApproval])).rows[0].status).toBe('approved');
  await a.query('BEGIN');const committedCorrection=await correction(a);expect(committedCorrection,JSON.stringify(committedCorrection)).toMatchObject({success:true,old_method:'cash',payment_method:'card'});await a.query('COMMIT');
  expect(await revision(branch)).toBe(rb+7);expect(await qty()).toBe(6);expect(await revision(ids.branchA)).toBe(ra);
  expect((await observer.query('SELECT status FROM public.approval_requests WHERE id=$1',[correctionApproval])).rows[0].status).toBe('consumed');
  const corrected=await correctionFacts(observer);
  expect(corrected.header).toEqual([{payment_method:'card',total:20,paid:20}]);expect(corrected.drawer).toEqual([{payment_method:'card',amount:20}]);
  expect(corrected.journal).toEqual([{...correctionBefore.journal[0],cash:0,bank:20}]);
  expect((await observer.query('SELECT branch_id,shift_id,effective_date::text effective_date,journal_id,amount::float8 amount,old_method,new_method,actor_id FROM private.fiscal_payment_correction_source WHERE sale_id=$1',[correctionSale])).rows).toEqual([{branch_id:branch,shift_id:shift,effective_date:date,journal_id:corrected.journal[0].id,amount:20,old_method:'cash',new_method:'card',actor_id:ids.users.cashier_b}]);
  await a.query('BEGIN');expect(await correction(a)).toMatchObject({success:true,unchanged:true});
  const reverseCorrection=await correction(a,correctionSale,'cash');expect(reverseCorrection).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(reverseCorrection.detail).toContain('FISCAL_PAYMENT_CORRECTION_SCOPE_UNSUPPORTED');await a.query('ROLLBACK');
  expect(await correctionFacts(observer)).toEqual(corrected);expect(await revision(branch)).toBe(rb+7);expect(await qty()).toBe(6);
  expect((await observer.query('SELECT * FROM private.fiscal_sale_source WHERE sale_id=$1',[correctionSale])).rows).toEqual(correctionOriginal);
  expect((await observer.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[branch])).rows).toEqual(oldReports);

  // Manual opening stage: actual existing shift is never backfilled. A new
  // opening gets immutable work-date provenance only after canonical insert.
  type OpenResult={success?:boolean;error?:string;detail?:string;shift_id?:string;already_open?:boolean;opening_amount?:number};
  async function openShift(db:pg.Client,target:string|null=branch){
   const r=await runAsPersist(db,ids.users.cashier_b,"SELECT public.open_shift($1,123,'QA actual shift open') r",[target]);
   expect(r.error).toBeUndefined();return r.rows[0].r as OpenResult;
  }
  async function openShiftRows(){
   return (await observer.query('SELECT id,opened_at,cashier_id,opening_amount::float8 opening FROM public.shifts WHERE branch_id=$1 AND status=\'open\'',[branch])).rows;
  }
  expect((await observer.query<{ready:boolean}>('SELECT private.fiscal_shift_open_stage_ready($1) ready',[org[branch]])).rows[0].ready).toBe(false);
  await a.query('BEGIN');expect(await openShift(a)).toMatchObject({success:true,already_open:true,shift_id:shift});await a.query('ROLLBACK');
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_shift_open_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await a.query('BEGIN');expect(await openShift(a,null)).toMatchObject({success:true,already_open:true,shift_id:shift});await a.query('ROLLBACK');
  expect((await observer.query('SELECT shift_id FROM private.fiscal_shift_open_source WHERE shift_id=$1',[shift])).rows).toHaveLength(0);
  expect(await revision(branch)).toBe(rb+7);
  // Existing canonical close, only to prepare a genuinely closed synthetic
  // fixture for the new-open path. It is not a staged fiscal close proof.
  await observer.query("UPDATE public.orders SET payment_status='paid',payment_at=now() WHERE id=$1",[ids.rows.orders.other]);
  await a.query('BEGIN');const oldClose=await runAsPersist(a,ids.users.cashier_b,"SELECT public.close_shift($1,NULL,'QA prior fixture close') r",[shift]);
  expect(oldClose.error).toBeUndefined();expect(oldClose.rows[0].r,JSON.stringify(oldClose.rows[0].r)).toMatchObject({success:true});await a.query('COMMIT');
  const originalShift=(await observer.query('SELECT to_jsonb(s) record FROM public.shifts s WHERE id=$1',[shift])).rows;
  expect(await openShiftRows()).toHaveLength(0);expect(await revision(branch)).toBe(rb+7);
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[branch,date]);
  const sealedOpen=await openShift(a);expect(sealedOpen).toMatchObject({success:false,error:'UNKNOWN_ERROR'});expect(sealedOpen.detail).toContain('FISCAL_PERIOD_SEALED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[branch]);
  const unknownOpen=await openShift(a);expect(unknownOpen).toMatchObject({success:false,error:'UNKNOWN_ERROR'});expect(unknownOpen.detail).toContain('FISCAL_EFFECTIVE_DATE_UNKNOWN');await a.query('ROLLBACK');
  expect(await openShiftRows()).toHaveLength(0);expect(await revision(branch)).toBe(rb+7);
  await a.query('BEGIN');await a.query(`CREATE FUNCTION private.qa_shift_open_touch_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_SHIFT_OPEN_TOUCH_FAILED'; END;$q$;
    CREATE TRIGGER qa_shift_open_touch_failure BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_shift_open_touch_failure();`);
  const openFault=await openShift(a);expect(openFault).toMatchObject({success:false,error:'UNKNOWN_ERROR'});expect(openFault.detail).toContain('QA_SHIFT_OPEN_TOUCH_FAILED');
  expect((await a.query("SELECT id FROM public.shifts WHERE branch_id=$1 AND status='open'",[branch])).rows).toHaveLength(0);
  expect((await a.query('SELECT shift_id FROM private.fiscal_shift_open_source WHERE branch_id=$1',[branch])).rows).toHaveLength(0);
  await a.query('ROLLBACK');expect(await revision(branch)).toBe(rb+7);
  await a.query('BEGIN');const pendingOpen=await openShift(a);expect(pendingOpen,JSON.stringify(pendingOpen)).toMatchObject({success:true,already_open:false,opening_amount:0});
  await observer.query('BEGIN');try{expect((await observer.query('SELECT branch_id FROM private.fiscal_period_registry WHERE branch_id=$1 FOR UPDATE NOWAIT',[ids.branchA])).rows).toHaveLength(1);}finally{await observer.query('ROLLBACK');}
  await a.query('ROLLBACK');expect(await openShiftRows()).toHaveLength(0);expect(await revision(branch)).toBe(rb+7);
  expect((await observer.query('SELECT shift_id FROM private.fiscal_shift_open_source WHERE shift_id=$1',[pendingOpen.shift_id])).rows).toHaveLength(0);
  expect((await observer.query('SELECT id FROM public.shift_operations WHERE shift_id=$1',[pendingOpen.shift_id])).rows).toHaveLength(0);
  await a.query('BEGIN');const committedOpen=await openShift(a);expect(committedOpen,JSON.stringify(committedOpen)).toMatchObject({success:true,already_open:false,opening_amount:0});await a.query('COMMIT');
  const actualNew=await openShiftRows();expect(actualNew).toHaveLength(1);expect(actualNew[0]).toMatchObject({id:committedOpen.shift_id,cashier_id:ids.users.cashier_b,opening:0});
  const actualOpening=(await observer.query("SELECT id,operation_type,payment_method,amount::float8 amount,created_by FROM public.shift_operations WHERE shift_id=$1",[committedOpen.shift_id])).rows;
  expect(actualOpening).toHaveLength(1);expect(actualOpening[0]).toMatchObject({operation_type:'opening',payment_method:'cash',amount:0,created_by:ids.users.cashier_b});
  const openingProof=(await observer.query('SELECT shift_id,branch_id,effective_date::text effective_date,opened_at,opened_by,opening_operation_id,opening_amount::float8 opening FROM private.fiscal_shift_open_source WHERE shift_id=$1',[committedOpen.shift_id])).rows;
  expect(openingProof).toEqual([{shift_id:committedOpen.shift_id,branch_id:branch,effective_date:date,opened_at:actualNew[0].opened_at,opened_by:ids.users.cashier_b,opening_operation_id:actualOpening[0].id,opening:0}]);
  expect(await revision(branch)).toBe(rb+8);expect(await revision(ids.branchA)).toBe(ra);expect(await qty()).toBe(6);
  await a.query('BEGIN');expect(await openShift(a)).toMatchObject({success:true,already_open:true,shift_id:committedOpen.shift_id});await a.query('COMMIT');
  expect(await revision(branch)).toBe(rb+8);expect(await openShiftRows()).toEqual(actualNew);
  expect((await observer.query('SELECT to_jsonb(s) record FROM public.shifts s WHERE id=$1',[shift])).rows).toEqual(originalShift);
  expect((await observer.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[branch])).rows).toEqual(oldReports);

  // Counted close binds only to the immutable opening just committed, never
  // to prior or spanning shifts. Real canonical tender operations exercise
  // the original cash-only expected-drawer calculation.
  const newShift=committedOpen.shift_id!;
  const initialOpeningProof=(await observer.query('SELECT * FROM private.fiscal_shift_open_source WHERE shift_id=$1',[newShift])).rows;
  async function newShiftSale(db:pg.Client,splitPayment=false){
   const tenderArg=splitPayment?"p_payments := $6::jsonb":"p_paid_amount := $6::numeric,p_payment_method := 'cash'";
   const fn=splitPayment?'process_sale_split':'process_sale';
   const r=await runAsPersist(db,ids.users.cashier_b,`SELECT public.${fn}(
    p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
    p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,${tenderArg},
    p_status := 'completed',p_items := $4::jsonb,p_shift_id := $5,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,
    ['QA-NEW-SHIFT-'+randomUUID(),branch,ids.whB,items,newShift,splitPayment?tender:20]);
   expect(r.error).toBeUndefined();expect(r.rows[0].r,JSON.stringify(r.rows[0].r)).toMatchObject({success:true});return r.rows[0].r as SaleResult;
  }
  await a.query('BEGIN');await newShiftSale(a);await newShiftSale(a,true);await a.query('COMMIT');
  expect(await qty()).toBe(4);expect(await revision(branch)).toBe(rb+10);
  const expectedCash=Number((await observer.query<{n:string}>('SELECT public._compute_shift_expected_cash($1)::text n',[newShift])).rows[0].n);
  expect(expectedCash).toBe(25);const counted=27;
  const priorNewState=(await observer.query('SELECT to_jsonb(s) record FROM public.shifts s WHERE id=$1',[newShift])).rows;
  const priorNewOps=(await observer.query('SELECT to_jsonb(so) record FROM public.shift_operations so WHERE shift_id=$1 ORDER BY id',[newShift])).rows;
  async function closeCount(db:pg.Client,target=newShift,amount:number|null=counted,actor=ids.users.cashier_b){
   const r=await runAsPersist(db,actor,"SELECT public.close_shift($1,$2,'QA verified counted close') r",[target,amount]);
   expect(r.error).toBeUndefined();return r.rows[0].r as RefundResult;
  }
  async function currentShiftUnchanged(){
   expect((await observer.query('SELECT to_jsonb(s) record FROM public.shifts s WHERE id=$1',[newShift])).rows).toEqual(priorNewState);
   expect((await observer.query('SELECT to_jsonb(so) record FROM public.shift_operations so WHERE shift_id=$1 ORDER BY id',[newShift])).rows).toEqual(priorNewOps);
   expect((await observer.query('SELECT shift_id FROM private.fiscal_shift_close_source WHERE shift_id=$1',[newShift])).rows).toHaveLength(0);
   expect(await revision(branch)).toBe(rb+10);
  }
  expect((await observer.query<{ready:boolean}>('SELECT private.fiscal_shift_close_stage_ready($1) ready',[org[branch]])).rows[0].ready).toBe(false);
  // Disabled close remains ordinary actual canonical behavior in a rolled-back fixture.
  await a.query('BEGIN');expect(await closeCount(a)).toMatchObject({success:true,expected:25,actual:27,difference:2});await a.query('ROLLBACK');await currentShiftUnchanged();
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_shift_close_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await a.query('BEGIN');expect(await closeCount(a,shift,0)).toMatchObject({success:false,error:'SHIFT_CLOSED'});await a.query('ROLLBACK');
  // An actual prior-style open without staged provenance cannot be attributed;
  // the disposable transaction uses the other branch and rolls back entirely.
  await a.query('BEGIN');
  await a.query("CREATE OR REPLACE FUNCTION private.fiscal_shift_open_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT false $qa$");
  const unknownShift=await runAsPersist(a,ids.users.cashier,"SELECT public.open_shift($1,0,'QA unstaged opening') r",[ids.branchA]);
  expect(unknownShift.error).toBeUndefined();expect(unknownShift.rows[0].r).toMatchObject({success:true,already_open:false});
  const unknownShiftId=(unknownShift.rows[0].r as OpenResult).shift_id!;
  const noOpening=await closeCount(a,unknownShiftId,0,ids.users.cashier);expect(noOpening).toMatchObject({success:false,error:'UNKNOWN_ERROR'});expect(noOpening.detail).toContain('FISCAL_SHIFT_OPEN_SOURCE_UNKNOWN');
  await a.query('ROLLBACK');expect(await revision(ids.branchA)).toBe(ra);
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[branch,date]);
  const sealedClose=await closeCount(a);expect(sealedClose).toMatchObject({success:false,error:'UNKNOWN_ERROR'});expect(sealedClose.detail).toContain('FISCAL_PERIOD_SEALED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[branch]);
  const unresolvedClose=await closeCount(a);expect(unresolvedClose).toMatchObject({success:false,error:'UNKNOWN_ERROR'});expect(unresolvedClose.detail).toContain('FISCAL_EFFECTIVE_DATE_UNKNOWN');await a.query('ROLLBACK');
  await a.query('BEGIN');const missingCount=await closeCount(a,newShift,null);expect(missingCount).toMatchObject({success:false,error:'UNKNOWN_ERROR'});expect(missingCount.detail).toContain('FISCAL_SHIFT_COUNT_REQUIRED');await a.query('ROLLBACK');
  await a.query('BEGIN');const unresolvedOrder=await runAsPersist(a,ids.users.cashier_b,"SELECT public.create_order($1,'takeaway',NULL,NULL,NULL,NULL,$2::jsonb,20,0,'amount',0,20,$3) r",[branch,items,ids.users.cashier_b]);
  expect(unresolvedOrder.error).toBeUndefined();expect(unresolvedOrder.rows[0].r,JSON.stringify(unresolvedOrder.rows[0].r)).toMatchObject({success:true});
  expect(await closeCount(a)).toMatchObject({success:false,error:'OPEN_ORDERS_BLOCK_SHIFT_CLOSE'});await a.query('ROLLBACK');await currentShiftUnchanged();
  await a.query('BEGIN');await a.query(`CREATE FUNCTION private.qa_counted_close_fault() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_COUNTED_CLOSE_TOUCH_FAILED'; END;$q$;
    CREATE TRIGGER qa_counted_close_fault BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_counted_close_fault();`);
  const countedFault=await closeCount(a);expect(countedFault).toMatchObject({success:false,error:'UNKNOWN_ERROR'});expect(countedFault.detail).toContain('QA_COUNTED_CLOSE_TOUCH_FAILED');
  expect((await a.query('SELECT to_jsonb(s) record FROM public.shifts s WHERE id=$1',[newShift])).rows).toEqual(priorNewState);
  expect((await a.query('SELECT shift_id FROM private.fiscal_shift_close_source WHERE shift_id=$1',[newShift])).rows).toHaveLength(0);
  await a.query('ROLLBACK');await currentShiftUnchanged();
  await a.query('BEGIN');const pendingCount=await closeCount(a);expect(pendingCount,JSON.stringify(pendingCount)).toMatchObject({success:true,expected:25,actual:27,difference:2});
  await observer.query('BEGIN');try{expect((await observer.query('SELECT branch_id FROM private.fiscal_period_registry WHERE branch_id=$1 FOR UPDATE NOWAIT',[ids.branchA])).rows).toHaveLength(1);}finally{await observer.query('ROLLBACK');}
  await a.query('ROLLBACK');await currentShiftUnchanged();
  await a.query('BEGIN');const committedCount=await closeCount(a);expect(committedCount,JSON.stringify(committedCount)).toMatchObject({success:true,expected:25,actual:27,difference:2});await a.query('COMMIT');
  const savedCount=(await observer.query('SELECT id,opened_at,closed_at,status,expected_amount::float8 expected,actual_amount::float8 actual,difference::float8 difference FROM public.shifts WHERE id=$1',[newShift])).rows;
  expect(savedCount).toEqual([{id:newShift,opened_at:actualNew[0].opened_at,closed_at:expect.any(Date),status:'closed',expected:25,actual:27,difference:2}]);
  const closeProof=(await observer.query('SELECT shift_id,branch_id,effective_date::text effective_date,opened_at,closed_at,opening_operation_id,closed_by,expected_amount::float8 expected,actual_amount::float8 actual,difference::float8 difference FROM private.fiscal_shift_close_source WHERE shift_id=$1',[newShift])).rows;
  expect(closeProof).toEqual([{shift_id:newShift,branch_id:branch,effective_date:date,opened_at:savedCount[0].opened_at,closed_at:savedCount[0].closed_at,opening_operation_id:actualOpening[0].id,closed_by:ids.users.cashier_b,expected:25,actual:27,difference:2}]);
  expect(await revision(branch)).toBe(rb+11);expect(await revision(ids.branchA)).toBe(ra);expect(await qty()).toBe(4);
  await a.query('BEGIN');expect(await closeCount(a)).toMatchObject({success:false,error:'SHIFT_CLOSED'});await a.query('ROLLBACK');
  expect(await revision(branch)).toBe(rb+11);expect((await observer.query('SELECT to_jsonb(so) record FROM public.shift_operations so WHERE shift_id=$1 ORDER BY id',[newShift])).rows).toEqual(priorNewOps);
  expect((await observer.query('SELECT * FROM private.fiscal_shift_open_source WHERE shift_id=$1',[newShift])).rows).toEqual(initialOpeningProof);
  expect((await observer.query('SELECT to_jsonb(s) record FROM public.shifts s WHERE id=$1',[shift])).rows).toEqual(originalShift);
  expect((await observer.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[branch])).rows).toEqual(oldReports);


 },30000);

 it('actual ordinary manual day closes the real configured due window from staged shift and cash source, never a guessed past date',async()=>{
  const organization=org[ids.branchB];
  const branch=(await observer.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES('QA fiscal actual due day',$1) RETURNING id",[organization])).rows[0].id;
  await observer.query('SELECT public.seed_account_mappings($1)',[branch]);await observer.query('SELECT public.seed_treasury_accounts($1)',[branch]);
  const wh=(await observer.query<{id:string}>("INSERT INTO public.warehouses(name,branch_id,is_active,is_default) VALUES('QA day warehouse',$1,true,true) RETURNING id",[branch])).rows[0].id;
  const product=randomUUID(),unit=randomUUID();
  await observer.query('INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,$3,10,20,true)',[product,'QA day actual product',branch]);
  await observer.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA day actual unit','ready',$3,10,20,true)",[unit,'QA-DAY-'+unit,branch]);
  await observer.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[product,unit]);
  await observer.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,10,10)',[unit,branch,wh]);
  await attachRawComponentToUnit(observer,unit,branch,wh,10,10);
  // Actual near-future server cutoff in the isolated fixture; no clock or
  // persisted event timestamp override. Prepare all other data first.
  await observer.query("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time',((now()-interval '30 minutes') AT TIME ZONE 'Africa/Cairo')::time,((now()+interval '8 seconds') AT TIME ZONE 'Africa/Cairo')::time) ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[branch]);
  const day=(await observer.query<{d:string}>('SELECT private.current_fixed_business_date($1,now())::text d',[branch])).rows[0].d;
  const cutoff=(await observer.query<{cutoff:Date}>('SELECT private.business_day_fixed_cutoff($1,$2) cutoff',[branch,day])).rows[0].cutoff;
  await observer.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at)
   VALUES($1,$2::date,($2::date+(SELECT business_day_start FROM public.branch_settings WHERE branch_id=$1)) AT TIME ZONE 'Africa/Cairo',now())`,[branch,day]);
  await observer.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,sealed_through,first_period_start,evidence_revision) VALUES($1,$2,$3::date-1,$3,0)',[branch,organization,day]);
  expect((await observer.query<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[organization,branch])).rows[0].d).toBe(day);
  expect((await observer.query<{ready:boolean}>('SELECT private.fiscal_manual_day_close_ready($1) ready',[organization])).rows[0].ready).toBe(false);
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_manual_day_close_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  const qaActor=ids.users.super_admin;
  async function manualDate(db:pg.Client,targetBranch=branch,targetDay=day){
   return runAsPersist(db,qaActor,'SELECT public.day_close($1,$2::date) r',[targetBranch,targetDay]);
  }
  await a.query('BEGIN');const actualOpen=await runAsPersist(a,qaActor,"SELECT public.open_shift($1,0,'QA due-day opening') r",[branch]);
  expect(actualOpen.error).toBeUndefined();expect(actualOpen.rows[0].r,JSON.stringify(actualOpen.rows[0].r)).toMatchObject({success:true,already_open:false});
  const shiftId=(actualOpen.rows[0].r as {shift_id:string}).shift_id;await a.query('COMMIT');
  await a.query('BEGIN');const openDay=await manualDate(a);expect(openDay.error).toContain('FISCAL_DAY_OPEN_SHIFT_UNSUPPORTED');await a.query('ROLLBACK');
  expect(await revision(branch)).toBe(1);
  const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
  await a.query('BEGIN');const actualSale=await runAsPersist(a,qaActor,`SELECT public.process_sale(
   p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
   p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,p_paid_amount := 20,
   p_payment_method := 'cash',p_status := 'completed',p_items := $4::jsonb,p_shift_id := $5,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,
   ['QA-DUE-DAY-'+randomUUID(),branch,wh,items,shiftId]);
  expect(actualSale.error).toBeUndefined();expect(actualSale.rows[0].r,JSON.stringify(actualSale.rows[0].r)).toMatchObject({success:true});
  const saleId=(actualSale.rows[0].r as {sale_id:string}).sale_id;await a.query('COMMIT');
  await a.query('BEGIN');const actualClose=await runAsPersist(a,qaActor,"SELECT public.close_shift($1,22,'QA due-day counted close') r",[shiftId]);
  expect(actualClose.error).toBeUndefined();expect(actualClose.rows[0].r,JSON.stringify(actualClose.rows[0].r)).toMatchObject({success:true,expected:20,actual:22,difference:2});await a.query('COMMIT');
  expect(await revision(branch)).toBe(3);
  const originalOpen=(await observer.query('SELECT * FROM private.fiscal_shift_open_source WHERE shift_id=$1',[shiftId])).rows;
  const originalCount=(await observer.query('SELECT * FROM private.fiscal_shift_close_source WHERE shift_id=$1',[shiftId])).rows;
  const originalSale=(await observer.query('SELECT * FROM private.fiscal_sale_source WHERE sale_id=$1',[saleId])).rows;
  expect(originalOpen).toHaveLength(1);expect(originalCount).toHaveLength(1);expect(originalSale).toHaveLength(1);
  await a.query('BEGIN');const early=await manualDate(a);expect(early.error).toBeUndefined();expect(early.rows[0].r).toMatchObject({success:false,error:'BUSINESS_DAY_NOT_FINISHED'});await a.query('ROLLBACK');
  expect(await saved(observer,branch,day)).toHaveLength(0);expect(await revision(branch)).toBe(3);
  // Wait until the real configured cutoff using the database's actual clock.
  // Next transaction has a new server now(); no simulated clock or old date.
  await observer.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))+0.15)::float8)',[cutoff]);
  expect((await observer.query<{due:boolean}>('SELECT now()>=$1::timestamptz due',[cutoff])).rows[0].due).toBe(true);
  const priorState=(await observer.query('SELECT to_jsonb(s) state FROM public.business_day_state s WHERE branch_id=$1',[branch])).rows;
  const oldBranchA=(await saved(observer,ids.branchA,due[ids.branchA]));
  const revA=await revision(ids.branchA);
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[branch,day]);
  const sealed=await manualDate(a);expect(sealed.error).toContain('FISCAL_PERIOD_SEALED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[branch]);
  const unknown=await manualDate(a);expect(unknown.error).toContain('FISCAL_DAY_STATE_REQUIRED');await a.query('ROLLBACK');
  await a.query('BEGIN');const oldUnknown=await manualDate(a,ids.branchA,due[ids.branchA]);expect(oldUnknown.error).toContain('FISCAL_DAY_CLOSE_SOURCE_UNKNOWN');await a.query('ROLLBACK');
  expect(await saved(observer,ids.branchA,due[ids.branchA])).toEqual(oldBranchA);expect(await revision(ids.branchA)).toBe(revA);
  await a.query('BEGIN');await a.query(`CREATE FUNCTION private.qa_manual_day_touch_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
   BEGIN RAISE EXCEPTION 'QA_MANUAL_DAY_TOUCH_FAILED'; END;$q$;
   CREATE TRIGGER qa_manual_day_touch_failure BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_manual_day_touch_failure();`);
  const failed=await manualDate(a);expect(failed.error).toContain('QA_MANUAL_DAY_TOUCH_FAILED');await a.query('ROLLBACK');
  expect(await saved(observer,branch,day)).toHaveLength(0);expect((await observer.query('SELECT to_jsonb(s) state FROM public.business_day_state s WHERE branch_id=$1',[branch])).rows).toEqual(priorState);expect(await revision(branch)).toBe(3);
  await a.query('BEGIN');const pending=await manualDate(a);expect(pending.error,JSON.stringify(pending)).toBeUndefined();expect(pending.rows[0].r).toMatchObject({success:true,already_closed:false});
  await observer.query('BEGIN');try{expect((await observer.query('SELECT branch_id FROM private.fiscal_period_registry WHERE branch_id=$1 FOR UPDATE NOWAIT',[ids.branchA])).rows).toHaveLength(1);}finally{await observer.query('ROLLBACK');}
  await a.query('ROLLBACK');expect(await saved(observer,branch,day)).toHaveLength(0);expect((await observer.query('SELECT to_jsonb(s) state FROM public.business_day_state s WHERE branch_id=$1',[branch])).rows).toEqual(priorState);expect(await revision(branch)).toBe(3);
  await a.query('BEGIN');const completed=await manualDate(a);expect(completed.error,JSON.stringify(completed)).toBeUndefined();expect(completed.rows[0].r).toMatchObject({success:true,already_closed:false});await a.query('COMMIT');
  const result=completed.rows[0].r as CloseResult&{report:Record<string,unknown>};
  const actual=(await saved(observer,branch,day));expect(actual).toHaveLength(1);expect(actual[0].id).toBe(result.daily_close_id);
  expect(actual[0].report_snapshot).toEqual(result.report);expect(result.report).toMatchObject({cash_sales:20,cash_after_outflows:20,net_sales:20,shifts:[expect.objectContaining({shift_id:shiftId,expected_amount:20,actual_amount:22,difference:2})],sales_details:[expect.objectContaining({sale_id:saleId,paid_amount:20,payment_method:'cash'})]});
  const receipt=(await observer.query('SELECT s.daily_close_id,s.branch_id,s.effective_date::text effective_date,s.closed_by,s.window_end,s.snapshot_digest,md5(c.report_snapshot::text) actual_digest FROM private.fiscal_manual_day_close_source s JOIN public.daily_closes c ON c.id=s.daily_close_id WHERE s.branch_id=$1',[branch])).rows;
  expect(receipt).toEqual([{daily_close_id:result.daily_close_id,branch_id:branch,effective_date:day,closed_by:qaActor,window_end:cutoff,snapshot_digest:expect.any(String),actual_digest:expect.any(String)}]);expect(receipt[0].snapshot_digest).toBe(receipt[0].actual_digest);
  const nextDay=(await observer.query<{d:string}>('SELECT ($1::date+1)::text d',[day])).rows[0].d;
  expect(await state(branch)).toBe(nextDay);expect(await revision(branch)).toBe(4);
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[branch,day]);
  const replay=await manualDate(a);expect(replay.error).toBeUndefined();expect(replay.rows[0].r).toMatchObject({success:true,already_closed:true,daily_close_id:result.daily_close_id});await a.query('ROLLBACK');
  expect(await saved(observer,branch,day)).toEqual(actual);expect(await revision(branch)).toBe(4);expect(await saved(observer,ids.branchA,due[ids.branchA])).toEqual(oldBranchA);expect(await revision(ids.branchA)).toBe(revA);
  expect((await observer.query('SELECT * FROM private.fiscal_shift_open_source WHERE shift_id=$1',[shiftId])).rows).toEqual(originalOpen);
  expect((await observer.query('SELECT * FROM private.fiscal_shift_close_source WHERE shift_id=$1',[shiftId])).rows).toEqual(originalCount);
  expect((await observer.query('SELECT * FROM private.fiscal_sale_source WHERE sale_id=$1',[saleId])).rows).toEqual(originalSale);
 },35000);

 it('actual operational rollover freezes only the original report and preserves an uncounted open shift',async()=>{
  const organization=org[ids.branchB],qaActor=ids.users.super_admin;
  const branch=(await observer.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES('QA actual rollover source',$1) RETURNING id",[organization])).rows[0].id;
  await observer.query('SELECT public.seed_account_mappings($1)',[branch]);await observer.query('SELECT public.seed_treasury_accounts($1)',[branch]);
  const wh=(await observer.query<{id:string}>("INSERT INTO public.warehouses(name,branch_id,is_active,is_default) VALUES('QA rollover warehouse',$1,true,true) RETURNING id",[branch])).rows[0].id;
  const product=randomUUID(),unit=randomUUID();
  await observer.query('INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,$3,10,20,true)',[product,'QA rollover product',branch]);
  await observer.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA rollover unit','ready',$3,10,20,true)",[unit,'QA-ROLL-'+unit,branch]);
  await observer.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[product,unit]);
  await observer.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,10,10)',[unit,branch,wh]);
  await attachRawComponentToUnit(observer,unit,branch,wh,10,10);
  await observer.query("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time',((now()-interval '30 minutes') AT TIME ZONE 'Africa/Cairo')::time,((now()+interval '8 seconds') AT TIME ZONE 'Africa/Cairo')::time) ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[branch]);
  const day=(await observer.query<{d:string}>('SELECT private.current_fixed_business_date($1,now())::text d',[branch])).rows[0].d;
  const cutoff=(await observer.query<{cutoff:Date}>('SELECT private.business_day_fixed_cutoff($1,$2) cutoff',[branch,day])).rows[0].cutoff;
  await observer.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at)
    VALUES($1,$2::date,($2::date+(SELECT business_day_start FROM public.branch_settings WHERE branch_id=$1)) AT TIME ZONE 'Africa/Cairo',now())`,[branch,day]);
  await observer.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,sealed_through,first_period_start,evidence_revision) VALUES($1,$2,$3::date-1,$3,0)',[branch,organization,day]);
  expect((await observer.query<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[organization,branch])).rows[0].d).toBe(day);
  expect((await observer.query<{ready:boolean}>('SELECT private.fiscal_rollover_ready($1) ready',[organization])).rows[0].ready).toBe(false);
  await a.query('BEGIN');const actualOpen=await runAsPersist(a,qaActor,"SELECT public.open_shift($1,0,'QA rollover opening') r",[branch]);
  expect(actualOpen.error).toBeUndefined();expect(actualOpen.rows[0].r,JSON.stringify(actualOpen.rows[0].r)).toMatchObject({success:true,already_open:false});
  const shiftId=(actualOpen.rows[0].r as {shift_id:string}).shift_id;await a.query('COMMIT');
  const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
  await a.query('BEGIN');const actualSale=await runAsPersist(a,qaActor,`SELECT public.process_sale(
   p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
   p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,p_paid_amount := 20,
   p_payment_method := 'cash',p_status := 'completed',p_items := $4::jsonb,p_shift_id := $5,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,
   ['QA-ROLLOVER-'+randomUUID(),branch,wh,items,shiftId]);
  expect(actualSale.error).toBeUndefined();expect(actualSale.rows[0].r,JSON.stringify(actualSale.rows[0].r)).toMatchObject({success:true});
  const saleId=(actualSale.rows[0].r as {sale_id:string}).sale_id;await a.query('COMMIT');
  async function directRoll(db:pg.Client){return runAsPersist(db,qaActor,'SELECT public.rollover_business_day($1) r',[branch]);}
  async function wrapperRoll(db:pg.Client,target=day){return runAsPersist(db,qaActor,'SELECT public.day_close($1,$2::date) r',[branch,target]);}
  const beforeShift=(await observer.query('SELECT to_jsonb(s) row,md5(to_jsonb(s)::text) digest FROM public.shifts s WHERE id=$1',[shiftId])).rows;
  const beforeOps=(await observer.query('SELECT to_jsonb(so) row FROM public.shift_operations so WHERE shift_id=$1 ORDER BY id',[shiftId])).rows;
  const openingProof=(await observer.query('SELECT * FROM private.fiscal_shift_open_source WHERE shift_id=$1',[shiftId])).rows;
  const saleProof=(await observer.query('SELECT * FROM private.fiscal_sale_source WHERE sale_id=$1',[saleId])).rows;
  const originalState=(await observer.query('SELECT to_jsonb(s) state FROM public.business_day_state s WHERE branch_id=$1',[branch])).rows;
  const revA=await revision(ids.branchA);
  expect(await revision(branch)).toBe(2);expect(openingProof).toHaveLength(1);expect(saleProof).toHaveLength(1);
  await a.query('BEGIN');const inactive=await directRoll(a);expect(inactive.error).toBeUndefined();expect(inactive.rows[0].r).toMatchObject({success:false,error:'BUSINESS_DAY_NOT_FINISHED'});await a.query('ROLLBACK');
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_rollover_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await a.query('BEGIN');const early=await wrapperRoll(a);expect(early.error).toBeUndefined();expect(early.rows[0].r).toMatchObject({success:false,error:'BUSINESS_DAY_NOT_FINISHED'});await a.query('ROLLBACK');
  expect(await saved(observer,branch,day)).toHaveLength(0);expect(await revision(branch)).toBe(2);
  await observer.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))+0.15)::float8)',[cutoff]);
  expect((await observer.query<{due:boolean}>('SELECT now()>=$1::timestamptz due',[cutoff])).rows[0].due).toBe(true);
  const nextDay=(await observer.query<{d:string}>('SELECT ($1::date+1)::text d',[day])).rows[0].d;
  await a.query('BEGIN');const wrongDay=await wrapperRoll(a,nextDay);expect(wrongDay.error).toContain('FISCAL_ROLLOVER_REQUEST_DATE_UNKNOWN');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[branch,day]);
  const sealed=await directRoll(a);expect(sealed.error).toContain('FISCAL_PERIOD_SEALED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[branch]);
  const unknown=await directRoll(a);expect(unknown.error).toContain('FISCAL_DAY_STATE_REQUIRED');await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query(`CREATE FUNCTION private.qa_rollover_touch_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
   BEGIN RAISE EXCEPTION 'QA_ROLLOVER_TOUCH_FAILED'; END;$q$;
   CREATE TRIGGER qa_rollover_touch_failure BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_rollover_touch_failure();`);
  const failed=await directRoll(a);expect(failed.error).toContain('QA_ROLLOVER_TOUCH_FAILED');await a.query('ROLLBACK');
  expect(await saved(observer,branch,day)).toHaveLength(0);expect((await observer.query('SELECT to_jsonb(s) state FROM public.business_day_state s WHERE branch_id=$1',[branch])).rows).toEqual(originalState);expect(await revision(branch)).toBe(2);
  await a.query('BEGIN');const pending=await wrapperRoll(a);expect(pending.error,JSON.stringify(pending)).toBeUndefined();expect(pending.rows[0].r).toMatchObject({success:true,rolled_over:true,shift_preserved:true,shift_id:shiftId,closed_business_date:day,next_business_date:nextDay});
  await observer.query('BEGIN');try{expect((await observer.query('SELECT branch_id FROM private.fiscal_period_registry WHERE branch_id=$1 FOR UPDATE NOWAIT',[ids.branchA])).rows).toHaveLength(1);}finally{await observer.query('ROLLBACK');}
  await a.query('ROLLBACK');expect(await saved(observer,branch,day)).toHaveLength(0);expect((await observer.query('SELECT to_jsonb(s) state FROM public.business_day_state s WHERE branch_id=$1',[branch])).rows).toEqual(originalState);expect(await revision(branch)).toBe(2);
  await a.query('BEGIN');const completed=await wrapperRoll(a);expect(completed.error,JSON.stringify(completed)).toBeUndefined();expect(completed.rows[0].r).toMatchObject({success:true,rolled_over:true,shift_preserved:true,shift_id:shiftId,closed_business_date:day,next_business_date:nextDay});await a.query('COMMIT');
  const result=completed.rows[0].r as CloseResult&{report:Record<string,unknown>};
  const actual=await saved(observer,branch,day);expect(actual).toHaveLength(1);expect(actual[0].id).toBe(result.daily_close_id);expect(actual[0].report_snapshot).toEqual(result.report);
  expect(result.report).toMatchObject({cash_sales:20,net_sales:20,shifts:[expect.objectContaining({shift_id:shiftId,status:'open'})],sales_details:[expect.objectContaining({sale_id:saleId,paid_amount:20,payment_method:'cash'})]});
  const source=(await observer.query('SELECT s.daily_close_id,s.effective_date::text effective_date,s.next_date::text next_date,s.shift_id,s.opening_operation_id,s.cutoff_at,s.count_verified,s.shift_digest,s.snapshot_digest,md5(c.report_snapshot::text) actual_digest FROM private.fiscal_rollover_source s JOIN public.daily_closes c ON c.id=s.daily_close_id WHERE s.branch_id=$1',[branch])).rows;
  expect(source).toEqual([{daily_close_id:result.daily_close_id,effective_date:day,next_date:nextDay,shift_id:shiftId,opening_operation_id:openingProof[0].opening_operation_id,cutoff_at:cutoff,count_verified:false,shift_digest:beforeShift[0].digest,snapshot_digest:expect.any(String),actual_digest:expect.any(String)}]);
  expect(source[0].snapshot_digest).toBe(source[0].actual_digest);expect(await state(branch)).toBe(nextDay);expect(await revision(branch)).toBe(3);
  // This is operational evidence only. It must not enter counted day/shift
  // evidence or imply a verified opening balance for the owner.
  expect((await observer.query('SELECT daily_close_id FROM private.fiscal_manual_day_close_source WHERE daily_close_id=$1',[result.daily_close_id])).rows).toHaveLength(0);
  expect((await observer.query('SELECT shift_id FROM private.fiscal_shift_close_source WHERE shift_id=$1',[shiftId])).rows).toHaveLength(0);
  await a.query('BEGIN');const retry=await directRoll(a);expect(retry.error).toBeUndefined();expect(retry.rows[0].r).toMatchObject({success:false,error:'BUSINESS_DAY_NOT_FINISHED'});await a.query('ROLLBACK');
  await a.query('BEGIN');const spanningCount=await runAsPersist(a,qaActor,"SELECT public.close_shift($1,22,'QA unsupported spanning count') r",[shiftId]);
  expect(spanningCount.error).toBeUndefined();expect(spanningCount.rows[0].r).toMatchObject({success:false,error:'UNKNOWN_ERROR'});
  expect((spanningCount.rows[0].r as {detail:string}).detail).toContain('FISCAL_EFFECTIVE_DATE_UNKNOWN');await a.query('ROLLBACK');
  expect(await saved(observer,branch,day)).toEqual(actual);expect(await revision(branch)).toBe(3);expect(await revision(ids.branchA)).toBe(revA);
  expect((await observer.query('SELECT to_jsonb(s) row,md5(to_jsonb(s)::text) digest FROM public.shifts s WHERE id=$1',[shiftId])).rows).toEqual(beforeShift);
  expect((await observer.query('SELECT to_jsonb(so) row FROM public.shift_operations so WHERE shift_id=$1 ORDER BY id',[shiftId])).rows).toEqual(beforeOps);
  expect((await observer.query('SELECT * FROM private.fiscal_shift_open_source WHERE shift_id=$1',[shiftId])).rows).toEqual(openingProof);
  expect((await observer.query('SELECT * FROM private.fiscal_sale_source WHERE sale_id=$1',[saleId])).rows).toEqual(saleProof);
 },35000);

 it('trusted isolated one-branch worker dispatch commits independently from a pending and failed sibling at actual cutoff',async()=>{
  // Two new synthetic branches, no live scheduler or cron is invoked.
  // One has an actual counted shift; the other deliberately retains an open
  // shift. Neither worker result is automatically owner period evidence.
  const actor=ids.users.super_admin,orgId=org[ids.branchB];
  const fixture:Array<{branch:string;wh:string;product:string;unit:string;counted:boolean;day?:string;cutoff?:Date;shift?:string;sale?:string}>=[];
  for(const counted of [true,false]){
   const branch=(await observer.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES($1,$2) RETURNING id",[counted?'QA dispatch counted':'QA dispatch open',orgId])).rows[0].id;
   await observer.query('SELECT public.seed_account_mappings($1)',[branch]);await observer.query('SELECT public.seed_treasury_accounts($1)',[branch]);
   const wh=(await observer.query<{id:string}>("INSERT INTO public.warehouses(name,branch_id,is_active,is_default) VALUES('QA dispatch warehouse',$1,true,true) RETURNING id",[branch])).rows[0].id;
   const product=randomUUID(),unit=randomUUID();
   await observer.query('INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,$3,10,20,true)',[product,'QA dispatch product',branch]);
   await observer.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA dispatch unit','ready',$3,10,20,true)",[unit,'QA-DISPATCH-'+unit,branch]);
   await observer.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[product,unit]);
   await observer.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,10,10)',[unit,branch,wh]);
   await attachRawComponentToUnit(observer,unit,branch,wh,10,10);
   fixture.push({branch,wh,product,unit,counted});
  }
  // Configure the identical real near-future cutoff only after setup;
  // no clock override or past timestamp reconstruction.
  await observer.query(`INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end)
   SELECT x,'fixed_time',((now()-interval '30 minutes') AT TIME ZONE 'Africa/Cairo')::time,((now()+interval '10 seconds') AT TIME ZONE 'Africa/Cairo')::time
   FROM unnest($1::uuid[]) x ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end`,[fixture.map(f=>f.branch)]);
  for(const f of fixture){
   f.day=(await observer.query<{d:string}>('SELECT private.current_fixed_business_date($1,now())::text d',[f.branch])).rows[0].d;
   f.cutoff=(await observer.query<{cutoff:Date}>('SELECT private.business_day_fixed_cutoff($1,$2) cutoff',[f.branch,f.day])).rows[0].cutoff;
   await observer.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at)
     VALUES($1,$2::date,($2::date+(SELECT business_day_start FROM public.branch_settings WHERE branch_id=$1)) AT TIME ZONE 'Africa/Cairo',now())`,[f.branch,f.day]);
   await observer.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,sealed_through,first_period_start,evidence_revision) VALUES($1,$2,$3::date-1,$3,0)',[f.branch,orgId,f.day]);
   expect((await observer.query<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[orgId,f.branch])).rows[0].d).toBe(f.day);
   await a.query('BEGIN');const opened=await runAsPersist(a,actor,"SELECT public.open_shift($1,0,'QA scheduler source opening') r",[f.branch]);
   expect(opened.error).toBeUndefined();expect(opened.rows[0].r,JSON.stringify(opened.rows[0].r)).toMatchObject({success:true,already_open:false});
   f.shift=(opened.rows[0].r as {shift_id:string}).shift_id;await a.query('COMMIT');
   const items=JSON.stringify([{product_id:f.product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
   await a.query('BEGIN');const sale=await runAsPersist(a,actor,`SELECT public.process_sale(
    p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
    p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,p_paid_amount := 20,
    p_payment_method := 'cash',p_status := 'completed',p_items := $4::jsonb,p_shift_id := $5,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,
    ['QA-DISPATCH-'+randomUUID(),f.branch,f.wh,items,f.shift]);
   expect(sale.error).toBeUndefined();expect(sale.rows[0].r,JSON.stringify(sale.rows[0].r)).toMatchObject({success:true});f.sale=(sale.rows[0].r as {sale_id:string}).sale_id;await a.query('COMMIT');
   if(f.counted){
    await a.query('BEGIN');const close=await runAsPersist(a,actor,"SELECT public.close_shift($1,22,'QA scheduler counted source') r",[f.shift]);
    expect(close.error).toBeUndefined();expect(close.rows[0].r,JSON.stringify(close.rows[0].r)).toMatchObject({success:true,expected:20,actual:22,difference:2});await a.query('COMMIT');
   }
  }
  const [counted,open]=fixture;
  expect(counted.cutoff).toEqual(open.cutoff);expect(await revision(counted.branch)).toBe(3);expect(await revision(open.branch)).toBe(2);
  async function dispatchSources(f:typeof counted){
   return {
    shift:(await observer.query('SELECT to_jsonb(s) AS shift_row FROM public.shifts s WHERE id=$1',[f.shift])).rows,
    opening:(await observer.query('SELECT * FROM private.fiscal_shift_open_source WHERE shift_id=$1',[f.shift])).rows,
    counted:(await observer.query('SELECT * FROM private.fiscal_shift_close_source WHERE shift_id=$1',[f.shift])).rows,
    sale:(await observer.query('SELECT * FROM private.fiscal_sale_source WHERE sale_id=$1',[f.sale])).rows
   };
  }
  const countedSources=await dispatchSources(counted),openSources=await dispatchSources(open);
  expect(countedSources.opening).toHaveLength(1);expect(countedSources.counted).toHaveLength(1);expect(countedSources.sale).toHaveLength(1);
  expect(openSources.opening).toHaveLength(1);expect(openSources.counted).toHaveLength(0);expect(openSources.sale).toHaveLength(1);
  const countState=(await observer.query('SELECT to_jsonb(s) state FROM public.business_day_state s WHERE branch_id=$1',[counted.branch])).rows;
  const openState=(await observer.query('SELECT to_jsonb(s) state FROM public.business_day_state s WHERE branch_id=$1',[open.branch])).rows;
  // The real legacy all-branch worker remains unchanged. The test-only
  // dispatcher enumerates only the dedicated branches in a separate query,
  // then uses one owned postgres connection/transaction per branch.
  const hints=(await observer.query<{branch_id:string;work_date:string}>(`SELECT s.branch_id,s.business_date::text work_date FROM public.business_day_state s
   JOIN public.branches b ON b.id=s.branch_id AND b.is_active
   JOIN public.branch_settings bs ON bs.branch_id=s.branch_id AND bs.business_day_mode='fixed_time'
   WHERE s.branch_id=ANY($1::uuid[]) AND private.business_day_fixed_cutoff(s.branch_id,s.business_date)<=now()
   ORDER BY s.branch_id LIMIT 2`,[fixture.map(f=>f.branch)])).rows;
  expect(hints).toHaveLength(0);
  await observer.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))+0.15)::float8)',[counted.cutoff]);
  const dueHints=(await observer.query<{branch_id:string;work_date:string}>(`SELECT s.branch_id,s.business_date::text work_date FROM public.business_day_state s
   JOIN public.branches b ON b.id=s.branch_id AND b.is_active
   JOIN public.branch_settings bs ON bs.branch_id=s.branch_id AND bs.business_day_mode='fixed_time'
   WHERE s.branch_id=ANY($1::uuid[]) AND private.business_day_fixed_cutoff(s.branch_id,s.business_date)<=now()
   ORDER BY s.branch_id LIMIT 2`,[fixture.map(f=>f.branch)])).rows;
  expect(dueHints).toHaveLength(2);for(const f of fixture)expect(dueHints).toContainEqual({branch_id:f.branch,work_date:f.day});
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_scheduler_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT false $qa$");
  await a.query('BEGIN');expect(await stagedBranch(a,counted.branch)).toMatchObject({success:false,error:'FISCAL_SCHEDULER_NOT_READY'});await a.query('ROLLBACK');
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_scheduler_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  // Actual native worker transactions are independent. A returns success
  // in its pending transaction, but a dispatcher must not report that as
  // committed; B must be able to commit while A still holds its scope.
  await a.query('BEGIN');expect((await a.query('SELECT auth.uid() actor')).rows[0].actor).toBeNull();
  const pendingCounted=await stagedBranch(a,counted.branch);expect(pendingCounted,JSON.stringify(pendingCounted)).toMatchObject({success:true,kind:'snapshot',business_date:counted.day});
  await b.query('BEGIN');await b.query("SET LOCAL lock_timeout='3s'");expect((await b.query('SELECT auth.uid() actor')).rows[0].actor).toBeNull();
  const committedOpen=await stagedBranch(b,open.branch);expect(committedOpen,JSON.stringify(committedOpen)).toMatchObject({success:true,kind:'snapshot',business_date:open.day});await b.query('COMMIT');
  expect(await saved(observer,counted.branch,counted.day!)).toHaveLength(0);expect(await revision(counted.branch)).toBe(3);
  const openSaved=await saved(observer,open.branch,open.day!);expect(openSaved).toHaveLength(1);expect(openSaved[0].id).toBe(committedOpen.daily_close_id);
  expect(await revision(open.branch)).toBe(3);expect((await observer.query('SELECT to_jsonb(s) state FROM public.business_day_state s WHERE branch_id=$1',[open.branch])).rows).not.toEqual(openState);
  await a.query('ROLLBACK');
  expect(await saved(observer,counted.branch,counted.day!)).toHaveLength(0);expect((await observer.query('SELECT to_jsonb(s) state FROM public.business_day_state s WHERE branch_id=$1',[counted.branch])).rows).toEqual(countState);expect(await revision(counted.branch)).toBe(3);
  // One branch-specific terminal failure, installed only in the disposable
  // database and removed before retry. B's committed outcome is preserved.
  await observer.query(`CREATE FUNCTION private.qa_dispatch_branch_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN IF NEW.branch_id='${counted.branch}'::uuid THEN RAISE EXCEPTION 'QA_DISPATCH_BRANCH_FAILED'; END IF;RETURN NEW;END;$q$;
    CREATE TRIGGER qa_dispatch_branch_failure BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_dispatch_branch_failure();`);
  await a.query('BEGIN');const failed=await stagedBranch(a,counted.branch);expect(failed).toMatchObject({success:false,error:'FISCAL_SCHEDULER_WRITE_FAILED'});await a.query('ROLLBACK');
  expect(await saved(observer,counted.branch,counted.day!)).toHaveLength(0);expect((await observer.query('SELECT to_jsonb(s) state FROM public.business_day_state s WHERE branch_id=$1',[counted.branch])).rows).toEqual(countState);expect(await revision(counted.branch)).toBe(3);
  expect(await saved(observer,open.branch,open.day!)).toEqual(openSaved);expect(await revision(open.branch)).toBe(3);
  await observer.query('DROP TRIGGER qa_dispatch_branch_failure ON private.fiscal_period_registry;DROP FUNCTION private.qa_dispatch_branch_failure();');
  await a.query('BEGIN');const committedCounted=await stagedBranch(a,counted.branch);expect(committedCounted,JSON.stringify(committedCounted)).toMatchObject({success:true,kind:'snapshot',business_date:counted.day});await a.query('COMMIT');
  const countedSaved=await saved(observer,counted.branch,counted.day!);expect(countedSaved).toHaveLength(1);expect(countedSaved[0].id).toBe(committedCounted.daily_close_id);expect(await revision(counted.branch)).toBe(4);
  // Replaying stale candidate hints revalidates actual next state in each
  // branch; no extra report or revision. System close actor is NULL and the
  // configured boundary is not an owner cash count.
  for(const f of fixture){
   const expected=f.counted?4:3;
   const next=(await observer.query<{d:string}>('SELECT ($1::date+1)::text d',[f.day])).rows[0].d;expect(await state(f.branch)).toBe(next);
   await a.query('BEGIN');expect(await stagedBranch(a,f.branch)).toMatchObject({success:false,error:'FISCAL_DAY_NOT_DUE'});await a.query('ROLLBACK');expect(await revision(f.branch)).toBe(expected);
   const packet=(await observer.query('SELECT id,closed_at,closed_by,report_snapshot FROM public.daily_closes WHERE branch_id=$1 AND business_date=$2',[f.branch,f.day])).rows;
   expect(packet).toHaveLength(1);expect(packet[0]).toMatchObject({closed_at:f.cutoff,closed_by:null,report_snapshot:expect.objectContaining({cash_sales:20,net_sales:20,shifts:[expect.objectContaining({shift_id:f.shift,status:f.counted?'closed':'open'})],sales_details:[expect.objectContaining({sale_id:f.sale,paid_amount:20})]})});
   expect((await observer.query('SELECT daily_close_id FROM private.fiscal_manual_day_close_source WHERE daily_close_id=$1',[packet[0].id])).rows).toHaveLength(0);
   expect((await observer.query('SELECT daily_close_id FROM private.fiscal_rollover_source WHERE daily_close_id=$1',[packet[0].id])).rows).toHaveLength(0);
  }
  expect(await dispatchSources(counted)).toEqual(countedSources);expect(await dispatchSources(open)).toEqual(openSources);
  expect(await saved(observer,open.branch,open.day!)).toEqual(openSaved);expect(await saved(observer,counted.branch,counted.day!)).toEqual(countedSaved);
 },40000);
 it('actual top-level receipt scheduler commits one branch while another is deferred, then retries without global mutation',async()=>{
  // Fresh isolated organizations; no production cron registration. The old
  // close uses the ordinary canonical writer before any synthetic receipt.
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$");
  const fixtures:Array<{branch:string;organization:string;day:string;prior:string;receipt:string;oldPacket:unknown[]}>=[];
  for(const label of ['A','B']){
   const organization=(await observer.query<{id:string}>("INSERT INTO public.organizations(name,slug) VALUES($1,$2) RETURNING id",['QA independent '+label,'qa-independent-'+randomUUID()])).rows[0].id;
   const branch=(await observer.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES($1,$2) RETURNING id",['QA independent '+label,organization])).rows[0].id;
   await observer.query('SELECT public.seed_account_mappings($1)',[branch]);await observer.query('SELECT public.seed_treasury_accounts($1)',[branch]);
   const wh=(await observer.query<{id:string}>("INSERT INTO public.warehouses(name,branch_id,is_active,is_default) VALUES('QA independent warehouse',$1,true,true) RETURNING id",[branch])).rows[0].id;
   await observer.query("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time','00:00','23:59:59') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[branch]);
   const dates=(await observer.query<{day:string;prior:string}>(`WITH candidates AS (
    SELECT gs::date d FROM generate_series((now() AT TIME ZONE 'Africa/Cairo')::date-3,(now() AT TIME ZONE 'Africa/Cairo')::date,interval '1 day') gs)
    SELECT d::text AS "day",(d-1)::text AS "prior" FROM candidates WHERE private.business_day_fixed_cutoff($1,d)<=now()
    AND private.business_day_fixed_cutoff($1,d+1)>now() ORDER BY d DESC LIMIT 1`,[branch])).rows[0];
   await observer.query("INSERT INTO public.shifts(branch_id,cashier_id,opening_amount,status,opened_at,closed_at) VALUES($1,$2,0,'closed',($3::date+time '08:00') AT TIME ZONE 'Africa/Cairo',private.business_day_fixed_cutoff($1,$3)-interval '1 minute')",[branch,ids.users.super_admin,dates.prior]);
   await observer.query('BEGIN');
   try{expect(await close(observer,branch,dates.prior)).toMatchObject({success:true});await observer.query('COMMIT');}
   catch(error){await observer.query('ROLLBACK');throw error;}
   const oldPacket=await saved(observer,branch,dates.prior);expect(oldPacket).toHaveLength(1);
   await observer.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at)
    VALUES($1,$2::date,private.business_day_fixed_cutoff($1,$2::date-1),now())
    ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[branch,dates.day]);
   await observer.query("INSERT INTO public.sales(invoice_number,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at) VALUES($1,$2,$3,20,0,0,20,20,'cash','completed',($4::date+time '12:00') AT TIME ZONE 'Africa/Cairo')",['QA-INDEPENDENT-'+randomUUID(),branch,wh,dates.day]);
   await observer.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0)',[branch,organization,dates.prior]);
   const oldRow=(await observer.query<{id:string;digest:string;report_snapshot:Record<string,unknown>}>('SELECT id,md5(to_jsonb(c)::text) digest,report_snapshot FROM public.daily_closes c WHERE branch_id=$1 AND business_date=$2',[branch,dates.prior])).rows[0];
   const capture=randomUUID(),receipt=randomUUID(),boundaries={[branch]:{daily_close_id:oldRow.id,digest:oldRow.digest,window_start:oldRow.report_snapshot.window_start,window_end:oldRow.report_snapshot.window_end,confirmed_new_start:dates.day}};
   await observer.query("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[capture,organization,randomUUID(),ids.users.owner,dates.prior,{[branch]:0},boundaries]);
   await observer.query("INSERT INTO private.fiscal_prospective_receipt(id,organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}','{}')",[receipt,organization,capture,randomUUID(),ids.users.owner,dates.prior,{[branch]:0},boundaries]);
   org[branch]=organization;fixtures.push({branch,organization,day:dates.day,prior:dates.prior,receipt,oldPacket});
  }
  const [held,free]=fixtures;
  await observer.query('RESET app.user_id');await b.query('RESET app.user_id');
  expect((await observer.query("SELECT has_function_privilege('authenticated','private.run_due_fiscal_branch_closes()','EXECUTE') a,has_function_privilege('service_role','private.run_due_fiscal_branch_closes()','EXECUTE') s,has_function_privilege('anon','private.run_due_fiscal_branch_closes()','EXECUTE') n")).rows[0]).toEqual({a:false,s:false,n:false});
  await b.query('CALL private.run_due_fiscal_branch_closes()');
  for(const f of fixtures){expect(await saved(observer,f.branch,f.day)).toHaveLength(0);expect(await revision(f.branch)).toBe(0);}
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_scheduler_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
  // The existing global transaction refuses absent exact cron binding; it
  // cannot claim or perform either receipt branch's close itself.
  expect((await observer.query<{r:CloseResult}>('SELECT private.fiscal_scheduler_existing_route($1) r',[free.branch])).rows[0].r).toMatchObject({success:false,error:'FISCAL_INDEPENDENT_SCHEDULER_REQUIRED'});
  await a.query('BEGIN');await a.query('SELECT 1 FROM private.fiscal_period_registry WHERE branch_id=$1 FOR UPDATE',[held.branch]);
  await b.query('CALL private.run_due_fiscal_branch_closes()');
  const freeReport=await saved(observer,free.branch,free.day);expect(freeReport).toHaveLength(1);
  expect(freeReport[0].report_snapshot).toMatchObject({cash_sales:20,net_sales:20});
  expect(await revision(free.branch)).toBe(1);
  expect(await saved(observer,held.branch,held.day)).toHaveLength(0);expect(await revision(held.branch)).toBe(0);
  expect((await observer.query('SELECT result_code FROM private.fiscal_independent_scheduler_status WHERE branch_id=$1',[held.branch])).rows[0]).toEqual({result_code:'FISCAL_SCHEDULER_SCOPE_DEFERRED'});
  expect((await observer.query('SELECT result_code,daily_close_id FROM private.fiscal_independent_scheduler_status WHERE branch_id=$1',[free.branch])).rows[0]).toEqual({result_code:'FISCAL_CLOSE_COMMITTED',daily_close_id:freeReport[0].id});
  await a.query('ROLLBACK');
  await b.query('CALL private.run_due_fiscal_branch_closes()');
  const heldReport=await saved(observer,held.branch,held.day);expect(heldReport).toHaveLength(1);
  expect(await revision(held.branch)).toBe(1);
  expect(await saved(observer,free.branch,free.day)).toEqual(freeReport);expect(await revision(free.branch)).toBe(1);
  for(const f of fixtures){
   expect(await saved(observer,f.branch,f.prior)).toEqual(f.oldPacket);
   expect((await observer.query('SELECT closed_by IS NULL system FROM public.daily_closes WHERE branch_id=$1 AND business_date=$2',[f.branch,f.day])).rows[0]).toEqual({system:true});
  }
  await b.query('CALL private.run_due_fiscal_branch_closes()');expect(await revision(held.branch)).toBe(1);expect(await revision(free.branch)).toBe(1);
 },45000);
 it('catalogue exact installed workflow candidates and trigger bindings for remaining integration review',async()=>{
  // Metadata only from the owned synthetic schema; source text is not printed.
  const inventory=(await observer.query<{schema:string;name:string;signature:string;mutation_candidate:boolean;dynamic_candidate:boolean}>(`SELECT n.nspname schema,p.proname name,pg_get_function_identity_arguments(p.oid) signature,
      p.prosrc~*'\\m(INSERT[[:space:]]+INTO|UPDATE|DELETE[[:space:]]+FROM|TRUNCATE|MERGE[[:space:]]+INTO)\\M' mutation_candidate,
      p.prosrc~*'\\mEXECUTE\\M' dynamic_candidate
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY n.nspname,p.proname,p.oid`)).rows;
  const triggers=(await observer.query<{table_name:string;routine:string}>(`SELECT c.relname table_name,p.proname routine FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid WHERE n.nspname IN ('public','private') AND NOT t.tgisinternal ORDER BY c.relname,p.proname`)).rows;
  for(const name of ['run_due_business_day_closes','day_close','process_sale','process_refund','apply_stock_count','fiscal_scheduler_stage_close'])expect(inventory.some(x=>x.name===name)).toBe(true);
  expect(triggers.length).toBeGreaterThan(0);
  // Native candidate inventory is exhaustive for these schema routine/trigger
  // identities; regex flags are review hints only, not a proof of complete effects.
  console.info('FISCAL_NATIVE_ROUTINE_INVENTORY',JSON.stringify(inventory));
  console.info('FISCAL_NATIVE_TRIGGER_INVENTORY',JSON.stringify(triggers));
 });
});
