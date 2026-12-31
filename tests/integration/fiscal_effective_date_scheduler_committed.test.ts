/**
 * Committed branch-local day close scheduling rehearsal. New disposable local CI
 * database only; canonical day_close and date/window functions are unmodified.
 * The bounded scheduler/period admission is a test harness, not deployed cron.
 */
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const originalUrl=getDbUrl();
let enabled=false;
try{enabled=process.env.GITHUB_ACTIONS==='true'&&process.env.CI==='true'&&['localhost','127.0.0.1','[::1]'].includes(new URL(originalUrl).hostname);}catch{/* CI only */}
type CloseResult={success:boolean;error?:string;daily_close_id?:string;already_closed?:boolean;rolled_over?:boolean;shift_preserved?:boolean;closed_business_date?:string};
describe.skipIf(!enabled)('committed branch-local configured cutoff and day close retirement rehearsal',()=>{
 let control:pg.Client,a:pg.Client,b:pg.Client,observer:pg.Client,ids:RlsIds;
 const database='qa_dayfiscal_'+randomUUID().replace(/-/g,'');
 let created=false,oldSale='',missingSource='';
 const due:Record<string,string>={},old:Record<string,string>={};
 async function saved(db:pg.Client,branch:string,date:string){
  return (await db.query('SELECT id,closed_at,report_snapshot FROM public.daily_closes WHERE branch_id=$1 AND business_date=$2::date',[branch,date])).rows;
 }
 async function revision(branch:string){
  return Number((await observer.query<{revision:string}>('SELECT revision FROM private.qa_day_fiscal_scope WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function close(db:pg.Client,branch:string,date:string){
  const r=await runAsPersist(db,ids.users.super_admin,'SELECT public.day_close($1,$2::date) result',[branch,date]);
  expect(r.error).toBeUndefined();return r.rows[0].result as CloseResult;
 }
 async function boundedBranch(db:pg.Client,branch:string):Promise<CloseResult>{
  // Exactly one branch/work date per transaction; authoritative persisted state
  // under the synthetic scope lock, no caller-supplied posting date.
  const scope=(await db.query<{sealed_through:string}>('SELECT sealed_through::text FROM private.qa_day_fiscal_scope WHERE branch_id=$1 FOR UPDATE',[branch])).rows[0];
  const candidate=(await db.query<{day:string;due:boolean;mode:string}>(`SELECT s.business_date::text AS day,private.business_day_fixed_cutoff(s.branch_id,s.business_date)<=now() due,bs.business_day_mode AS mode
    FROM public.business_day_state s JOIN public.branch_settings bs ON bs.branch_id=s.branch_id WHERE s.branch_id=$1`,[branch])).rows[0];
  if(!scope||!candidate||candidate.mode!=='fixed_time')return {success:false,error:'QA_DATE_UNRESOLVED'};
  if(candidate.day<=scope.sealed_through)return {success:false,error:'QA_SEALED_STATE_REVIEW'};
  if(!candidate.due)return {success:false,error:'QA_NOT_DUE'};
  // Actual production worker must recover lagging state without rewriting the
  // existing report; if already present this harness stops rather than inventing recovery.
  if((await saved(db,branch,candidate.day)).length)return {success:false,error:'QA_RECORDED_STATE_REVIEW'};
  const r=await close(db,branch,candidate.day);
  if(r.success&&!r.already_closed){
   const persisted=await saved(db,branch,candidate.day);
   expect(persisted).toHaveLength(1);
   expect(r.closed_business_date).toBe(candidate.day);
   await db.query('UPDATE private.qa_day_fiscal_scope SET revision=revision+1 WHERE branch_id=$1',[branch]);
  }
  return r;
 }
 async function sourceAdmission(branch:string,sale:string){
  // A correction/refund that would update the original sale requires its
  // authoritative historical source period. Match exact saved windows, not
  // recomputation from today's setting or supplied browser date.
  const rows=(await observer.query<{business_date:string}>(`SELECT c.business_date::text FROM public.sales s
    JOIN public.daily_closes c ON c.branch_id=s.branch_id
    WHERE s.id=$2 AND s.branch_id=$1 AND c.status='closed'
      AND c.report_snapshot ?& ARRAY['window_start','window_end','sales_details']
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.report_snapshot->'sales_details')='array' THEN c.report_snapshot->'sales_details' ELSE '[]'::jsonb END) line
        WHERE line->>'sale_id'=s.id::text AND (line->>'created_at')::timestamptz=s.created_at)
      AND s.created_at>=(c.report_snapshot->>'window_start')::timestamptz
      AND s.created_at<=(c.report_snapshot->>'window_end')::timestamptz ORDER BY c.business_date`,[branch,sale])).rows;
  if(rows.length!==1)return 'QA_SOURCE_PERIOD_UNRESOLVED';
  const settled=(await observer.query<{sealed_through:string}>('SELECT sealed_through::text FROM private.qa_day_fiscal_scope WHERE branch_id=$1',[branch])).rows[0];
  return rows[0].business_date<=settled.sealed_through?'QA_HISTORICAL_SOURCE_SEALED':'QA_SOURCE_REVIEW_REQUIRED';
 }
 beforeAll(async()=>{
  if(!/^qa_dayfiscal_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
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
  await observer.query(`CREATE TABLE private.qa_day_fiscal_scope(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0,sealed_through date NOT NULL);
   REVOKE ALL ON private.qa_day_fiscal_scope FROM PUBLIC,anon,authenticated,service_role;`);
  await observer.query('INSERT INTO private.qa_day_fiscal_scope(branch_id,sealed_through) VALUES($1,$2),($3,$4)',[ids.branchA,old[ids.branchA],ids.branchB,old[ids.branchB]]);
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
 it('historical linked sale must not be reinterpreted when authorizing a correction/refund',async()=>{
  const source=(await observer.query('SELECT to_jsonb(s) source FROM public.sales s WHERE id=$1',[oldSale])).rows;
  const original=await saved(observer,ids.branchA,old[ids.branchA]);
  expect(original[0].report_snapshot.sales_details).toEqual(expect.arrayContaining([expect.objectContaining({sale_id:oldSale})]));
  expect(await sourceAdmission(ids.branchA,oldSale)).toBe('QA_HISTORICAL_SOURCE_SEALED');
  expect(await sourceAdmission(ids.branchA,missingSource)).toBe('QA_SOURCE_PERIOD_UNRESOLVED');
  // No old correction/refund is invoked. Canonical historical mutation paths
  // still require integration or a reviewed append-only current-period correction.
  expect((await observer.query('SELECT to_jsonb(s) source FROM public.sales s WHERE id=$1',[oldSale])).rows).toEqual(source);
  expect(await saved(observer,ids.branchA,old[ids.branchA])).toEqual(original);
 });
 it('one branch committed result survives another branch rollback; no report rewrite or duplicate',async()=>{
  const originals=await Promise.all([saved(observer,ids.branchA,old[ids.branchA]),saved(observer,ids.branchB,old[ids.branchB])]);
  await a.query('BEGIN');const aPending=await boundedBranch(a,ids.branchA);
  expect(aPending,JSON.stringify(aPending)).toMatchObject({success:true,already_closed:false});
  expect(await saved(observer,ids.branchA,due[ids.branchA])).toHaveLength(0);
  await b.query('BEGIN');await b.query("SET LOCAL lock_timeout='5s'");
  const bPending=await boundedBranch(b,ids.branchB);expect(bPending,JSON.stringify(bPending)).toMatchObject({success:true,rolled_over:true,shift_preserved:true});
  await b.query('COMMIT');const committed=[ids.branchB];
  await a.query('ROLLBACK');
  expect(committed).toEqual([ids.branchB]);expect(await revision(ids.branchA)).toBe(0);expect(await revision(ids.branchB)).toBe(1);
  expect(await saved(observer,ids.branchA,due[ids.branchA])).toHaveLength(0);
  const bOriginal=await saved(observer,ids.branchB,due[ids.branchB]);expect(bOriginal).toHaveLength(1);
  expect((await observer.query<{status:string}>('SELECT status FROM public.shifts WHERE id=$1',[ids.shiftB])).rows[0].status).toBe('open');
  await a.query('BEGIN');const again=await boundedBranch(a,ids.branchA);expect(again,JSON.stringify(again)).toMatchObject({success:true,already_closed:false});await a.query('COMMIT');committed.push(ids.branchA);
  const aOriginal=await saved(observer,ids.branchA,due[ids.branchA]);expect(aOriginal).toHaveLength(1);
  expect(committed).toEqual([ids.branchB,ids.branchA]);expect(await revision(ids.branchA)).toBe(1);
  for(const [session,branch] of [[a,ids.branchA],[b,ids.branchB]] as const){
   await session.query('BEGIN');expect((await boundedBranch(session,branch)).success).toBe(false);await session.query('COMMIT');
  }
  expect(await revision(ids.branchA)).toBe(1);expect(await revision(ids.branchB)).toBe(1);
  expect(await saved(observer,ids.branchA,due[ids.branchA])).toEqual(aOriginal);
  expect(await saved(observer,ids.branchB,due[ids.branchB])).toEqual(bOriginal);
  expect(await Promise.all([saved(observer,ids.branchA,old[ids.branchA]),saved(observer,ids.branchB,old[ids.branchB])])).toEqual(originals);
 },30000);
});
