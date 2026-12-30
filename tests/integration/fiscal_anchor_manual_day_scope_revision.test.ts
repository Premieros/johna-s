/**
 * Isolated native QA: prospective scope acquired by actual manual business-day
 * writers before canonical day state locks, touch once on actual success.
 * No runtime migration, no live close, no new public permission or endpoint.
 */
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-source-first-day:'+branch;
type Result={success?:boolean;already_closed?:boolean;rolled_over?:boolean;daily_close_id?:string;error?:string;shift_preserved?:boolean;closed_business_date?:string};

describe.skipIf(!local)('QA actual manual day close and rollover scope-first revision, never installed',()=>{
 let db:pg.Client,ids:RlsIds,available=false,due='',active='';
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);
  if(!available)return;
  // Same configured cutoff construction as canonical native rollover test.
  await db.query(`UPDATE public.branch_settings SET business_day_mode='fixed_time',
    business_day_start=((now()-interval '30 minutes') AT TIME ZONE 'Africa/Cairo')::time,
    business_day_end=((now()-interval '30 minutes') AT TIME ZONE 'Africa/Cairo')::time
    WHERE branch_id IN ($1,$2)`,[ids.branchA,ids.branchB]);
  const dates=(await db.query<{due:string;active:string}>(`SELECT
    (private.current_fixed_business_date($1,now())-1)::text AS due,
    private.current_fixed_business_date($1,now())::text AS active`,[ids.branchA])).rows[0];
  due=dates.due;active=dates.active;
  await db.query(`UPDATE public.shifts SET opened_at=now()-interval '2 hours',
    closed_at=now()-interval '1 hour',status='closed' WHERE id=$1`,[ids.shiftA]);
  await db.query(`UPDATE public.shifts SET opened_at=now()-interval '1 hour',
    closed_at=NULL,status='open' WHERE id=$1`,[ids.shiftB]);
  await db.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at)
    SELECT x,$3::date,private.business_day_fixed_cutoff(x,$3::date-1),now() FROM unnest(ARRAY[$1,$2]::uuid[]) x
    ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[ids.branchA,ids.branchB,due]);
  await db.query(`
    CREATE TABLE private.qa_day_revision(branch_id uuid PRIMARY KEY, revision bigint NOT NULL DEFAULT 0);
    REVOKE ALL ON TABLE private.qa_day_revision FROM PUBLIC,anon,authenticated,service_role;
    CREATE FUNCTION private.qa_day_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('qa-source-first-day:'||p_branch::text,0));
      PERFORM 1 FROM private.qa_day_revision WHERE branch_id=p_branch FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'QA_DAY_SCOPE_NOT_INITIALIZED'; END IF;
    END;$q$;
    CREATE FUNCTION private.qa_day_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
    BEGIN
      UPDATE private.qa_day_revision SET revision=revision+1 WHERE branch_id=p_branch;
      IF NOT FOUND THEN RAISE EXCEPTION 'QA_DAY_SCOPE_NOT_INITIALIZED'; END IF;
    END;$q$;
    REVOKE ALL ON FUNCTION private.qa_day_lock(uuid),private.qa_day_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_day_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  const specs=[
   {signature:'public.day_close(uuid,date)',
    acquire:"IF EXISTS (\n    SELECT 1 FROM public.shifts s\n    WHERE s.branch_id=p_branch_id AND s.status='open'\n  ) THEN",
    success:'RETURN v_result;',
    touch:"IF COALESCE((v_result->>'success')::boolean,false) IS TRUE AND COALESCE((v_result->>'already_closed')::boolean,false) IS NOT TRUE THEN PERFORM private.qa_day_touch(p_branch_id); END IF;"},
   {signature:'public.rollover_business_day(uuid)',
    acquire:"PERFORM pg_advisory_xact_lock(hashtextextended('business_day_state:'||p_branch_id::text,0));",
    success:"RETURN jsonb_build_object(\n    'success',true,\n    'rolled_over',true,",
    touch:'PERFORM private.qa_day_touch(p_branch_id);'}
  ];
  for(const spec of specs){
   const def=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[spec.signature])).rows[0].definition;
   expect(def.split(spec.acquire).length,spec.signature+' exact acquisition').toBe(2);
   expect(def.split(spec.success).length,spec.signature+' exact success').toBe(2);
   expect(def.indexOf(spec.acquire)).toBeGreaterThan(def.indexOf("'BRANCH_MISMATCH'"));
   expect(def.indexOf(spec.acquire)).toBeLessThan(def.indexOf(spec.success));
   await db.query(def.replace(spec.acquire,'PERFORM private.qa_day_lock(p_branch_id);\n  '+spec.acquire).replace(spec.success,spec.touch+'\n  '+spec.success));
  }
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function revision(branch=ids.branchA){
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_day_revision WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function close(branch:string,date:string){
  const r=await runAsPersist(db,ids.users.super_admin,'SELECT public.day_close($1,$2::date) AS result',[branch,date]);
  expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 async function saved(branch:string,date:string){
  return (await db.query('SELECT id,report_snapshot FROM public.daily_closes WHERE branch_id=$1 AND business_date=$2::date',[branch,date])).rows;
 }
 async function shift(branch:string){
  return (await db.query<{status:string}>('SELECT status FROM public.shifts WHERE branch_id=$1 ORDER BY opened_at DESC LIMIT 1',[branch])).rows[0].status;
 }
 it('due manual day writes one immutable snapshot, duplicate and early day do not advance revision',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_manual_day');
  try{
   const originalOther=await saved(ids.branchB,due);
   expect(await close(ids.branchA,active)).toMatchObject({success:false,error:'BUSINESS_DAY_NOT_FINISHED'});
   expect(await revision()).toBe(0);expect(await saved(ids.branchA,active)).toHaveLength(0);
   const result=await close(ids.branchA,due);
   expect(result,'manual day result: '+JSON.stringify(result)).toMatchObject({success:true,already_closed:false});
   const original=await saved(ids.branchA,due);
   expect(original).toHaveLength(1);expect(original[0].id).toBe(result.daily_close_id);
   expect(await revision()).toBe(1);
   expect(await close(ids.branchA,due)).toMatchObject({success:true,already_closed:true,daily_close_id:result.daily_close_id});
   expect(await saved(ids.branchA,due)).toEqual(original);expect(await revision()).toBe(1);
   expect(await shift(ids.branchA)).toBe('closed');expect(await saved(ids.branchB,due)).toEqual(originalOther);expect(await revision(ids.branchB)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_manual_day');await db.query('RELEASE SAVEPOINT qa_manual_day');}
  expect(await saved(ids.branchA,due)).toHaveLength(0);expect(await revision()).toBe(0);
 });
 it('manual day delegates to actual spanning-shift rollover once and preserves the shift',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_rollover');
  try{
   const result=await close(ids.branchB,due);
   expect(result,'rollover result: '+JSON.stringify(result)).toMatchObject({success:true,rolled_over:true,shift_preserved:true,closed_business_date:due});
   expect(await saved(ids.branchB,due)).toHaveLength(1);expect(await shift(ids.branchB)).toBe('open');
   expect(await revision(ids.branchB)).toBe(1);expect(await revision()).toBe(0);
   const prior=await saved(ids.branchB,due);
   expect(await close(ids.branchB,active)).toMatchObject({success:false,error:'BUSINESS_DAY_NOT_FINISHED'});
   expect(await saved(ids.branchB,due)).toEqual(prior);expect(await revision(ids.branchB)).toBe(1);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_rollover');await db.query('RELEASE SAVEPOINT qa_rollover');}
  expect(await saved(ids.branchB,due)).toHaveLength(0);expect(await revision(ids.branchB)).toBe(0);
 });
 it('failed revision persistence rolls back the actual snapshot and day state atomically',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_day_fault');
  try{
   const prior=(await db.query('SELECT to_jsonb(s) AS state FROM public.business_day_state s WHERE branch_id=$1',[ids.branchA])).rows;
   await db.query(`
    CREATE FUNCTION private.qa_day_revision_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_DAY_REVISION_WRITE_FAILED'; END;$q$;
    CREATE TRIGGER qa_day_revision_failure BEFORE UPDATE ON private.qa_day_revision FOR EACH ROW EXECUTE FUNCTION private.qa_day_revision_failure();
   `);
   await db.query('SAVEPOINT qa_failed_day_request');
   const result=await runAsPersist(db,ids.users.super_admin,'SELECT public.day_close($1,$2::date) AS result',[ids.branchA,due]);
   await db.query('ROLLBACK TO SAVEPOINT qa_failed_day_request');await db.query('RELEASE SAVEPOINT qa_failed_day_request');
   expect(result.error).toContain('QA_DAY_REVISION_WRITE_FAILED');
   expect(await revision()).toBe(0);expect(await saved(ids.branchA,due)).toHaveLength(0);
   expect((await db.query('SELECT to_jsonb(s) AS state FROM public.business_day_state s WHERE branch_id=$1',[ids.branchA])).rows).toEqual(prior);
   expect(await shift(ids.branchA)).toBe('closed');
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_day_fault');await db.query('RELEASE SAVEPOINT qa_day_fault');}
 });
 it('actual manual day waits behind a pre-held prospective scope and holds it until rollback; unrelated branch independent',async ctx=>{
  if(!available)return ctx.skip();
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  const dbPid=(await db.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const waiterPid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  async function waitForLock(pid:number){
   for(let i=0;i<40;i++){
    const state=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
    if(state.rows[0].waiting)return true;
    await new Promise(resolve=>setTimeout(resolve,25));
   }return false;
  }
  await db.query('SAVEPOINT qa_day_wait');await db.query("SET LOCAL lock_timeout='5s'");
  await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
  let closing:Promise<Result>|null=null,waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false;
  try{
   await waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   closing=close(ids.branchA,due);void closing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');
   expect(await closing).toMatchObject({success:true,already_closed:false});
   expect(await revision()).toBe(1);expect(await saved(ids.branchA,due)).toHaveLength(1);
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(error=>({ok:false,error}));
   expect(await waitForLock(waiterPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_day_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});
   expect(await revision()).toBe(0);expect(await saved(ids.branchA,due)).toHaveLength(0);
  }finally{
   if(closing&&!waiting){await waiter.query('ROLLBACK').catch(()=>{});await closing.catch(()=>{});}
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_day_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});await db.query('RELEASE SAVEPOINT qa_day_wait').catch(()=>{});
   await waiter.end();await observer.end();
  }
 },30000);
});
