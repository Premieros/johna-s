/** Synthetic first evidence slice only. Native canonical saved-close/report source, no seal or runtime materializer. */
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const first='2025-12-29',gap='2025-12-30',end='2025-12-31';
describe.skipIf(!local)('fiscal native saved-close evidence first slice (QA only)',()=>{
 let db:pg.Client,ids:RlsIds,available=false,firstId='',endId='',badId='';
 const originals=async()=> (await db.query('SELECT id::text,md5(to_jsonb(c)::text) digest FROM public.daily_closes c WHERE branch_id IN($1,$2) ORDER BY id',[ids.branchA,ids.branchB])).rows;
 async function close(branch:string,day:string,cash:number,kind:'normal'|'early'='normal'){
  const times=(await db.query<{ws:Date;we:Date;saved:Date}>(`SELECT (($1::date::timestamp+interval '8 hours') AT TIME ZONE 'Africa/Cairo') ws,
   ((($1::date+1)::timestamp+interval '3 hours') AT TIME ZONE 'Africa/Cairo') we,
   CASE WHEN $2='early' THEN (($1::date::timestamp+interval '7 hours') AT TIME ZONE 'Africa/Cairo') ELSE ((($1::date+1)::timestamp+interval '3 hours') AT TIME ZONE 'Africa/Cairo') END saved`,[day,kind])).rows[0];
  const snapshot={success:true,business_day_mode:'fixed_time',window_start:times.ws.toISOString(),window_end:times.we.toISOString(),cash_after_outflows:cash,cash_sales:cash,cash_expenses:0,cash_purchases:0,gross_sales:cash+5,net_sales:cash+5,expenses:0,payment_methods:[{method:'card',sales_total:5}]};
  return (await db.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,$2,'closed',$3,$3,$4) RETURNING id`,[branch,day,times.saved,snapshot])).rows[0].id;
 }
 // Test-local proposed source slice uses actual canonical saved rows, not current recomputed financial values.
 // The temporary evidence records are explicit synthetic inputs; no production opening/nonoperation materializer exists.
 async function coverage(branch:string){
  return (await db.query<{result:{eligible:boolean;missing_days:string[];invalid_days:string[];opening:number|null;source_ids:string[];source_digests:string[]}}>(`
   WITH expected AS (SELECT d::date work_date FROM generate_series($2::date,$3::date,interval '1 day') d), source AS (
     SELECT c.id,c.business_date work_date,c.closed_at,c.created_at,c.report_snapshot snap,md5(to_jsonb(c)::text) digest
     FROM public.daily_closes c WHERE c.branch_id=$1 AND c.business_date BETWEEN $2 AND $3 AND c.status='closed'
   ), source_windows AS (
     SELECT *, CASE WHEN pg_input_is_valid(snap->>'window_start','timestamp with time zone') THEN (snap->>'window_start')::timestamptz END ws,
     CASE WHEN pg_input_is_valid(snap->>'window_end','timestamp with time zone') THEN (snap->>'window_end')::timestamptz END we FROM source
   ), classified AS (
     SELECT e.work_date,(SELECT count(*) FROM source_windows s WHERE s.work_date=e.work_date) n,
       EXISTS(SELECT 1 FROM qa_fiscal_nonoperation p WHERE p.branch_id=$1 AND p.business_date=e.work_date) nonoperation,
       EXISTS(SELECT 1 FROM source_windows s WHERE s.work_date=e.work_date AND (
         s.ws IS NULL OR s.we IS NULL OR s.snap->>'business_day_mode' IS DISTINCT FROM 'fixed_time'
         OR (s.ws AT TIME ZONE 'Africa/Cairo')::date<>e.work_date OR s.we<=s.ws
         OR LEAST(s.closed_at,s.created_at)<s.we
         OR jsonb_typeof(s.snap->'cash_after_outflows') IS DISTINCT FROM 'number'
         OR EXISTS(SELECT 1 FROM source_windows t WHERE t.work_date<s.work_date AND t.we>s.ws)
       )) invalid
     FROM expected e
   ), opening AS (SELECT cash_amount FROM qa_fiscal_verified_opening WHERE branch_id=$1 AND operating_start=$2::date)
   SELECT jsonb_build_object(
     'eligible',EXISTS(SELECT 1 FROM opening) AND NOT EXISTS(SELECT 1 FROM classified WHERE (n=0 AND NOT nonoperation) OR n>1 OR invalid OR (n>0 AND nonoperation)),
     'missing_days',COALESCE((SELECT jsonb_agg(work_date::text ORDER BY work_date) FROM classified WHERE n=0 AND NOT nonoperation),'[]'::jsonb),
     'invalid_days',COALESCE((SELECT jsonb_agg(work_date::text ORDER BY work_date) FROM classified WHERE n>1 OR invalid OR (n>0 AND nonoperation)),'[]'::jsonb),
     'opening',(SELECT cash_amount FROM opening),
     'source_ids',COALESCE((SELECT jsonb_agg(id::text ORDER BY work_date,id) FROM source),'[]'::jsonb),
     'source_digests',COALESCE((SELECT jsonb_agg(digest ORDER BY work_date,id) FROM source),'[]'::jsonb)) result
  `,[branch,first,end])).rows[0].result;
 }
 async function report(){
  const r=await runAs(db,ids.users.branch_manager,'SELECT public.get_branch_treasury_final_closes($1,365) result',[ids.branchA]);
  expect(r.error).toBeUndefined();
  return r.rows[0].result as {success:boolean;rows:Array<Record<string,unknown>>};
 }
 beforeAll(async()=>{
   db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
   await db.query(`UPDATE public.roles SET permissions=permissions||'["reports.view","history.unlimited"]'::jsonb WHERE role='branch_manager'`);
   await db.query(`CREATE TEMP TABLE qa_fiscal_verified_opening(branch_id uuid,operating_start date,cash_amount numeric NOT NULL,evidence_id text NOT NULL UNIQUE,PRIMARY KEY(branch_id,operating_start)) ON COMMIT DROP;
   CREATE TEMP TABLE qa_fiscal_nonoperation(branch_id uuid,business_date date,evidence_id text NOT NULL UNIQUE,PRIMARY KEY(branch_id,business_date)) ON COMMIT DROP`);
   firstId=await close(ids.branchA,first,100);endId=await close(ids.branchA,end,20);
   badId=await close(ids.branchB,end,50,'early');
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('canonical display opening is zero while authoritative opening and date gap remain unknown; exact overnight close preserved',async ctx=>{
  if(!available)return ctx.skip();
  const before=await originals(),r=await report();
  expect(r.success).toBe(true);
  expect(r.rows.find(row=>row.daily_close_id===firstId)).toMatchObject({cash_opening:0,cash_closing:100});
  expect(r.rows.find(row=>row.daily_close_id===endId)).toMatchObject({business_date:end,close_window_review_reason:null,cash_after_outflows:20,card:5});
  const source=(await db.query<{localend:string}>(`SELECT ((report_snapshot->>'window_end')::timestamptz AT TIME ZONE 'Africa/Cairo')::date::text localend FROM public.daily_closes WHERE id=$1`,[endId])).rows[0];
  expect(source.localend).toBe('2026-01-01');
  const p=await coverage(ids.branchA);expect(p).toMatchObject({eligible:false,opening:null,missing_days:[gap],invalid_days:[],source_ids:[firstId,endId]});
  expect(p.source_digests).toHaveLength(2);
  expect(await originals()).toEqual(before);
 });
 it('requires explicit synthetic opening and nonoperation evidence independently, never default zero; stable digest and sibling isolation',async ctx=>{
  if(!available)return ctx.skip();const before=await originals();
  await db.query('SAVEPOINT proof');
  try{
   await db.query("INSERT INTO qa_fiscal_verified_opening VALUES($1,$2,75,'QA-counted-opening-A')",[ids.branchA,first]);
   expect(await coverage(ids.branchA)).toMatchObject({eligible:false,opening:75,missing_days:[gap]});
   await db.query("INSERT INTO qa_fiscal_nonoperation VALUES($1,$2,'QA-documented-nonoperation-A')",[ids.branchA,gap]);
   const p=await coverage(ids.branchA);expect(p).toMatchObject({eligible:true,opening:75,missing_days:[],invalid_days:[],source_ids:[firstId,endId]});
   expect(await coverage(ids.branchA)).toEqual(p);
   expect(await coverage(ids.branchB)).toMatchObject({eligible:false,opening:null,source_ids:[badId],invalid_days:[end],missing_days:[first,gap]});
   // Nonoperation cannot certify a day that actually has a saved close.
   await db.query("INSERT INTO qa_fiscal_nonoperation VALUES($1,$2,'QA-conflicting-nonoperation')",[ids.branchA,end]);
   expect(await coverage(ids.branchA)).toMatchObject({eligible:false,invalid_days:[end]});
   expect(await originals()).toEqual(before);
  }finally{await db.query('ROLLBACK TO SAVEPOINT proof');await db.query('RELEASE SAVEPOINT proof');}
  expect(await coverage(ids.branchA)).toMatchObject({eligible:false,opening:null,missing_days:[gap]});
 });
 it('canonical unique branch/date prevents duplicate saved close; original records unchanged',async ctx=>{
  if(!available)return ctx.skip();const before=await originals();
  await db.query('SAVEPOINT duplicate_close');try{
   await expect(close(ids.branchA,end,999)).rejects.toThrow(/duplicate key|unique constraint/i);
  }finally{await db.query('ROLLBACK TO SAVEPOINT duplicate_close');await db.query('RELEASE SAVEPOINT duplicate_close');}
  expect(await originals()).toEqual(before);
  expect((await coverage(ids.branchA)).source_ids).toEqual([firstId,endId]);
 });
});