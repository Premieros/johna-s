/**
 * Native synthetic scheduled day-close replay. Actual private worker definition
 * altered only inside local rollback transaction. No scheduler invocation on
 * live systems; no new grants, runtime migration, or fiscal close.
 */
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {seedRlsFixture,type RlsIds} from './rls';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-source-first-scheduled-day:'+branch;
type WorkerResult={success:boolean;closed_count:number;errors:Array<{branch_id:string;error:string}>;closed:Array<{branch_id:string;business_date:string}>};

describe.skipIf(!local)('QA actual scheduled day close scope-first revisions, never installed',()=>{
 let db:pg.Client,ids:RlsIds,due='';
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);
  await db.query(`UPDATE public.branch_settings SET business_day_mode='fixed_time',
     business_day_start='08:00',business_day_end='02:30' WHERE branch_id=$1`,[ids.branchA]);
  await db.query("UPDATE public.branch_settings SET business_day_mode='shift_span' WHERE branch_id=$1",[ids.branchB]);
  const dates=(await db.query<{due:string}>(`WITH candidates AS (
     SELECT gs::date AS d FROM generate_series(((now() AT TIME ZONE 'Africa/Cairo')::date-3),
       (now() AT TIME ZONE 'Africa/Cairo')::date,interval '1 day') gs)
    SELECT d::text AS due FROM candidates WHERE private.business_day_fixed_cutoff($1,d)<=now()
      AND private.business_day_fixed_cutoff($1,d+1)>now() ORDER BY d DESC LIMIT 1`,[ids.branchA])).rows;
  expect(dates).toHaveLength(1);due=dates[0].due;
  await db.query(`UPDATE public.shifts SET opened_at=(($2::date+time '08:00') AT TIME ZONE 'Africa/Cairo'),
     closed_at=NULL,status='open' WHERE id=$1`,[ids.shiftA,due]);
  await db.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at)
     VALUES($1,$2::date,(($2::date+time '08:00') AT TIME ZONE 'Africa/Cairo'),now())
     ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[ids.branchA,due]);
  await db.query(`
   CREATE TABLE private.qa_scheduled_day_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_scheduled_day_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_scheduled_day_lock(p_branch uuid) RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   DECLARE v_state jsonb;
   BEGIN
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-source-first-scheduled-day:'||p_branch::text,0));
     PERFORM 1 FROM private.qa_scheduled_day_revision WHERE branch_id=p_branch FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_SCHEDULED_SCOPE_NOT_INITIALIZED'; END IF;
     SELECT jsonb_build_object('business_date',business_date,'started_at',started_at) INTO v_state
     FROM public.business_day_state WHERE branch_id=p_branch;
     RETURN v_state;
   END;$q$;
   CREATE FUNCTION private.qa_scheduled_day_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     UPDATE private.qa_scheduled_day_revision SET revision=revision+1 WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_SCHEDULED_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_scheduled_day_lock(uuid),private.qa_scheduled_day_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  // The isolated native DB contains synthetic fixtures only. Preserve the
  // real worker's branch selection exactly; initialize private QA scopes for
  // all branch rows, not a changed or filtered scheduler implementation.
  await db.query('INSERT INTO private.qa_scheduled_day_revision(branch_id) SELECT id FROM public.branches');
  const sig='private.run_due_business_day_closes()';
  const def=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[sig])).rows[0].definition;
  const declare='v_closed_count integer := 0;';
  const acquire="PERFORM pg_advisory_xact_lock(hashtextextended('auto_business_day_close:'||v_branch.branch_id::text,0));";
  const insertSuccess='IF v_close_id IS NOT NULL THEN';
  const branchDone='END LOOP;\n    EXCEPTION WHEN OTHERS THEN';
  for(const marker of [declare,acquire,insertSuccess,branchDone])expect(def.split(marker).length,marker).toBe(2);
  const overlaid=def
    .replace(declare,"v_qa_before jsonb;\n  v_qa_after jsonb;\n  v_qa_touched boolean;\n  "+declare)
    .replace(acquire,"v_qa_before:=private.qa_scheduled_day_lock(v_branch.branch_id);\n      v_qa_touched:=false;\n      "+acquire)
    .replace(insertSuccess,insertSuccess+"\n          PERFORM private.qa_scheduled_day_touch(v_branch.branch_id);\n          v_qa_touched:=true;")
    .replace(branchDone,"END LOOP;\n      IF NOT v_qa_touched THEN\n        SELECT jsonb_build_object('business_date',business_date,'started_at',started_at) INTO v_qa_after FROM public.business_day_state WHERE branch_id=v_branch.branch_id;\n        IF v_qa_before IS DISTINCT FROM v_qa_after THEN PERFORM private.qa_scheduled_day_touch(v_branch.branch_id); END IF;\n      END IF;\n    EXCEPTION WHEN OTHERS THEN");
  await db.query(overlaid);
  const acl=(await db.query<{allowed:boolean}>("SELECT has_function_privilege('authenticated','private.run_due_business_day_closes()','EXECUTE') AS allowed")).rows[0].allowed;
  expect(acl).toBe(false);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function revision(branch=ids.branchA){
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_scheduled_day_revision WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function run(){
  return (await db.query<{r:WorkerResult}>('SELECT private.run_due_business_day_closes() AS r')).rows[0].r;
 }
 async function saved(branch:string,date=due){
  return (await db.query('SELECT id,closed_at,closed_by,report_snapshot FROM public.daily_closes WHERE branch_id=$1 AND business_date=$2::date',[branch,date])).rows;
 }
 async function state(branch:string){
  return (await db.query('SELECT to_jsonb(s) AS state FROM public.business_day_state s WHERE branch_id=$1',[branch])).rows;
 }
 it('scheduled due day records exact configured cutoff and preserves spanning shift; repeated worker is a no-op',async()=>{
  await db.query('SAVEPOINT qa_auto_day');
  try{
   const other=await state(ids.branchB);const a=await run();
   expect(a.errors.filter(e=>e.branch_id===ids.branchA),'scheduled result: '+JSON.stringify(a)).toEqual([]);
   expect(a.closed.filter(x=>x.branch_id===ids.branchA)).toHaveLength(1);
   const snapshot=await saved(ids.branchA);expect(snapshot).toHaveLength(1);
   expect(snapshot[0].closed_by).toBeNull();
   const cutoff=(await db.query<{cutoff:string}>('SELECT private.business_day_fixed_cutoff($1,$2::date)::text AS cutoff',[ids.branchA,due])).rows[0].cutoff;
   expect(new Date(snapshot[0].closed_at).getTime()).toBe(new Date(cutoff).getTime());
   expect((await db.query('SELECT status FROM public.shifts WHERE id=$1',[ids.shiftA])).rows[0].status).toBe('open');
   expect(await revision()).toBe(1);expect(await revision(ids.branchB)).toBe(0);expect(await state(ids.branchB)).toEqual(other);
   const postState=await state(ids.branchA);const b=await run();
   expect(b.closed.filter(x=>x.branch_id===ids.branchA)).toHaveLength(0);
   expect(await saved(ids.branchA)).toEqual(snapshot);expect(await state(ids.branchA)).toEqual(postState);expect(await revision()).toBe(1);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_auto_day');await db.query('RELEASE SAVEPOINT qa_auto_day');}
  expect(await saved(ids.branchA)).toHaveLength(0);expect(await revision()).toBe(0);
 });
 it('stored closed date recovery without a new closure advances only state and invalidates prior preview',async()=>{
  await db.query('SAVEPOINT qa_auto_state');
  try{
   await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
    VALUES($1,$2::date,'closed',private.business_day_fixed_cutoff($1,$2::date),jsonb_build_object('sentinel','original'))`,[ids.branchA,due]);
   const snapshot=await saved(ids.branchA);const prior=await state(ids.branchA);
   const a=await run();expect(a.errors.filter(e=>e.branch_id===ids.branchA)).toEqual([]);
   expect(a.closed.filter(x=>x.branch_id===ids.branchA)).toHaveLength(0);
   expect(await state(ids.branchA)).not.toEqual(prior);expect(await saved(ids.branchA)).toEqual(snapshot);expect(await revision()).toBe(1);
   await run();expect(await revision()).toBe(1);expect(await saved(ids.branchA)).toEqual(snapshot);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_auto_state');await db.query('RELEASE SAVEPOINT qa_auto_state');}
 });
 it('revision write failure rolls back scheduled branch snapshot and state with diagnostic, no false success for that day',async()=>{
  await db.query('SAVEPOINT qa_auto_fault');
  try{
   const prior=await state(ids.branchA);
   await db.query(`CREATE FUNCTION private.qa_scheduled_revision_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN IF NEW.branch_id='${ids.branchA}'::uuid THEN RAISE EXCEPTION 'QA_SCHEDULED_REVISION_WRITE_FAILED'; END IF; RETURN NEW; END;$q$;
    CREATE TRIGGER qa_scheduled_revision_failure BEFORE UPDATE ON private.qa_scheduled_day_revision FOR EACH ROW EXECUTE FUNCTION private.qa_scheduled_revision_failure();`);
   const a=await run();
   expect(a.errors).toContainEqual(expect.objectContaining({branch_id:ids.branchA,error:'QA_SCHEDULED_REVISION_WRITE_FAILED'}));
   expect(a.closed.filter(x=>x.branch_id===ids.branchA)).toHaveLength(0);expect(await revision()).toBe(0);
   expect(await saved(ids.branchA)).toHaveLength(0);expect(await state(ids.branchA)).toEqual(prior);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_auto_fault');await db.query('RELEASE SAVEPOINT qa_auto_fault');}
 });
 it('scheduled worker waits on prospective scope; non-scheduled branch stays independent; snapshot and revision roll back together',async()=>{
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
  await db.query('SAVEPOINT qa_auto_wait');await db.query("SET LOCAL lock_timeout='5s'");
  await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
  let writing:Promise<WorkerResult>|null=null,waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false;
  try{
   await waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   writing=run();void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');
   expect((await writing).closed.filter(x=>x.branch_id===ids.branchA)).toHaveLength(1);
   expect(await revision()).toBe(1);expect(await saved(ids.branchA)).toHaveLength(1);
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(error=>({ok:false,error}));
   expect(await waitForLock(waiterPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_auto_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});
   expect(await revision()).toBe(0);expect(await saved(ids.branchA)).toHaveLength(0);
  }finally{
   if(writing&&!waiting){await waiter.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_auto_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});await db.query('RELEASE SAVEPOINT qa_auto_wait').catch(()=>{});
   await waiter.end();await observer.end();
  }
 },30000);
});
