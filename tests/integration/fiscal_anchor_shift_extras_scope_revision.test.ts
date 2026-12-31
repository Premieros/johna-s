/**
 * Actual approved force and configured automatic shift closure, scope-first native QA only.
 * Underlying sale functions and all existing permission/stock/payment rules
 * remain unchanged. Temporary definitions and synthetic fixtures roll back.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {attachRawComponentToUnit} from './componentTestFixtures';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-source-first-shift-extras:'+branch;
type Result={success?:boolean;idempotent_replay?:boolean;sale_id?:string;invoice_number?:string;error?:string;split?:boolean};

describe.skipIf(!local)('QA actual force and auto shift closure scope-first revisions, never installed',()=>{
 let db:pg.Client,ids:RlsIds,available=false;
 const product=randomUUID(),unit=randomUUID();
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  await db.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[ids.whA,ids.branchA]);
  await db.query('INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,$3,10,20,true)',[product,'QA checkout product',ids.branchA]);
  await db.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA checkout unit','ready',$3,10,20,true)",[unit,'QA-CHECKOUT-'+unit,ids.branchA]);
  await db.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[product,unit]);
  await db.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,10,10)',[unit,ids.branchA,ids.whA]);
  await attachRawComponentToUnit(db,unit,ids.branchA,ids.whA,10,10);
  await db.query('UPDATE public.settings SET tax_enabled=false,tax_rate=0');
  // An original historical close must remain untouched by new checkout.
  await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
   VALUES($1,CURRENT_DATE-7,'closed',now()-interval '7 days',jsonb_build_object('sentinel','QA original close'))`,[ids.branchA]);
  await db.query(`
   CREATE TABLE private.qa_shift_extras_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_shift_extras_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_shift_extras_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-source-first-shift-extras:'||p_branch::text,0));
     PERFORM 1 FROM private.qa_shift_extras_revision WHERE branch_id=p_branch FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_SHIFT_EXTRAS_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   CREATE FUNCTION private.qa_shift_extras_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     UPDATE private.qa_shift_extras_revision SET revision=revision+1 WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_SHIFT_EXTRAS_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_shift_extras_lock(uuid),private.qa_shift_extras_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_shift_extras_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  await db.query("UPDATE public.orders SET payment_status='paid',payment_at=now() WHERE id=$1",[ids.rows.orders.own]);
  await db.query(`
   CREATE FUNCTION private.qa_shift_extras_source(p_shift uuid) RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   DECLARE b uuid;
   BEGIN
     SELECT branch_id INTO b FROM public.shifts WHERE id=p_shift;
     IF b IS NOT NULL AND auth.uid() IS NOT NULL AND (public.is_pos_admin() OR public.user_may_access_branch(b)) THEN
       PERFORM private.qa_shift_extras_lock(b);RETURN b;
     END IF;
     RETURN NULL;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_shift_extras_source(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  const force=(await db.query<{definition:string}>("SELECT pg_get_functiondef('public.force_close_shift(uuid,numeric,text)'::regprocedure) AS definition")).rows[0].definition;
  const decl='DECLARE\n  v_uid uuid := auth.uid();';
  const read='SELECT s.id, s.branch_id, s.cashier_id, s.opening_amount, s.status, s.notes\n    INTO v_shift\n  FROM public.shifts s\n  WHERE s.id = p_shift_id\n    AND (public.is_pos_admin() OR public.user_may_access_branch(s.branch_id))\n  FOR UPDATE;';
  const check="IF NOT public.can_permission('approvals.override') THEN";
  const success="RETURN jsonb_build_object(\n    'success', true,\n    'shift_id', p_shift_id,";
  for(const marker of [decl,read,check,success])expect(force.split(marker).length,marker).toBe(2);
  expect(force.indexOf(read)).toBeLessThan(force.indexOf(check));
  await db.query(force.replace(decl,decl+'\n  v_qa_scope uuid;')
   .replace(read,'v_qa_scope:=private.qa_shift_extras_source(p_shift_id);\n  '+read)
   .replace(check,"IF v_qa_scope IS DISTINCT FROM v_shift.branch_id THEN RAISE EXCEPTION 'QA_FORCE_SCOPE_CHANGED'; END IF;\n  "+check)
   .replace(success,'PERFORM private.qa_shift_extras_touch(v_shift.branch_id);\n  '+success));
  const auto=(await db.query<{definition:string}>("SELECT pg_get_functiondef('public.try_auto_close_branch_shift(uuid)'::regprocedure) AS definition")).rows[0].definition;
  const autoRead="SELECT * INTO v_shift\n  FROM public.shifts\n  WHERE branch_id=p_branch_id AND status='open'\n  ORDER BY opened_at,id\n  LIMIT 1\n  FOR UPDATE;";
  const autoSuccess="RETURN jsonb_build_object(\n    'success',true,\n    'closed',true,";
  expect(auto.split(autoRead).length).toBe(2);expect(auto.split(autoSuccess).length).toBe(2);
  expect(auto.indexOf(autoRead)).toBeGreaterThan(auto.indexOf("'BRANCH_MISMATCH'"));
  await db.query(auto.replace(autoRead,'PERFORM private.qa_shift_extras_lock(p_branch_id);\n  '+autoRead)
   .replace(autoSuccess,'PERFORM private.qa_shift_extras_touch(p_branch_id);\n  '+autoSuccess));
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function checkout(key:string,invoice:string,split=false,paid=20){
  const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
  const tender=split?JSON.stringify([{payment_method:'cash',amount:5},{payment_method:'card',amount:paid-5}]):paid;
  const fn=split?'process_sale_split_idempotent':'process_sale_idempotent';
  const args=split?'p_payments := $6::jsonb':"p_paid_amount := $6::numeric,p_payment_method := 'cash'";
  return runAsPersist(db,ids.users.cashier,`SELECT public.${fn}(
    p_client_operation_key := $1,p_invoice_number := $2,p_branch_id := $3,p_warehouse_id := $4,
    p_customer_id := NULL,p_salesperson_id := NULL,p_subtotal := 20,p_discount_amount := 0,
    p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,
    ${args},p_status := 'completed',p_items := $5::jsonb,p_shift_id := $7,
    p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL
  ) AS r`,[key,invoice,ids.branchA,ids.whA,items,tender,ids.shiftA]);
 }
 async function pay(key:string,invoice:string,split=false,paid=20){
  const result=await checkout(key,invoice,split,paid);expect(result.error).toBeUndefined();return result.rows[0].r as Result;
 }
 async function revision(branch=ids.branchA){
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_shift_extras_revision WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function qty(){
  return Number((await db.query<{qty:string}>('SELECT COALESCE(sum(quantity),0)::text AS qty FROM public.inventory_unit_batches WHERE unit_id=$1 AND branch_id=$2 AND warehouse_id=$3',[unit,ids.branchA,ids.whA])).rows[0].qty);
 }
 async function history(){
  return (await db.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[ids.branchA])).rows;
 }
 async function forceClose(amount:number){
  const r=await runAsPersist(db,ids.users.cashier,"SELECT public.force_close_shift($1,$2,'QA counted force close') AS r",[ids.shiftA,amount]);
  expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function autoClose(){
  const r=await runAsPersist(db,ids.users.cashier,'SELECT public.try_auto_close_branch_shift($1) AS r',[ids.branchA]);
  expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function approve(amount:number){
  const r=await runAsPersist(db,ids.users.cashier,'SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) AS r',
    ['force_close_shift','shift',ids.shiftA,JSON.stringify({actual_amount:amount}),'QA counted force close']);
  expect(r.error).toBeUndefined();expect(r.rows[0].r).toMatchObject({success:true,status:'pending'});
  const id=(r.rows[0].r as {request_id:string}).request_id;
  const d=await runAsPersist(db,ids.users.branch_manager,'SELECT public.decide_manager_approval($1,true,$2) AS r',[id,'QA approved counted amount']);
  expect(d.error).toBeUndefined();expect(d.rows[0].r).toMatchObject({success:true,status:'approved'});
  return id;
 }
 async function approvalStatus(id:string){
  return (await db.query('SELECT status FROM public.approval_requests WHERE id=$1',[id])).rows[0].status;
 }
 async function shiftState(){
  return (await db.query('SELECT status,opening_amount::float8 AS opening,expected_amount::float8 AS expected,actual_amount::float8 AS actual,difference::float8 AS difference FROM public.shifts WHERE id=$1',[ids.shiftA])).rows[0];
 }
 async function shiftOps(){
  return (await db.query('SELECT operation_type,payment_method,amount::float8 AS amount,reference_id FROM public.shift_operations WHERE shift_id=$1 ORDER BY id',[ids.shiftA])).rows;
 }
 it('actual force close binds one approved counted amount, preserves card/cash operations and closes once; revision fault restores approval and shift',async ctx=>{
  if(!available)return ctx.skip();
  const base=await qty(),closed=await history();
  await db.query('SAVEPOINT qa_force_shift');
  try{
   expect((await runAsPersist(db,ids.users.cashier,"SELECT public.can_permission('approvals.override') AS override")).rows[0]).toEqual({override:false});
   expect(await pay('force-cash:'+randomUUID(),'QA-FORCE-CASH-'+randomUUID())).toMatchObject({success:true});
   expect(await pay('force-split:'+randomUUID(),'QA-FORCE-SPLIT-'+randomUUID(),true)).toMatchObject({success:true,split:true});
   const original=await shiftState(),ops=await shiftOps();
   expect(await forceClose(27)).toMatchObject({success:false,error:'APPROVAL_REQUIRED'});expect(await revision()).toBe(0);
   const request=await approve(27);
   expect(await forceClose(28)).toMatchObject({success:false,error:'APPROVAL_REQUIRED'});
   expect(await approvalStatus(request)).toBe('approved');expect(await shiftState()).toEqual(original);
   await db.query('SAVEPOINT qa_force_fault');
   try{
    await db.query(`CREATE FUNCTION private.qa_force_revision_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
     BEGIN RAISE EXCEPTION 'QA_FORCE_REVISION_WRITE_FAILED'; END;$q$;
     CREATE TRIGGER qa_force_revision_failure BEFORE UPDATE ON private.qa_shift_extras_revision FOR EACH ROW EXECUTE FUNCTION private.qa_force_revision_failure();`);
    expect(await forceClose(27)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_FORCE_REVISION_WRITE_FAILED'});
    expect(await approvalStatus(request)).toBe('approved');expect(await shiftState()).toEqual(original);expect(await shiftOps()).toEqual(ops);expect(await revision()).toBe(0);
   }finally{await db.query('ROLLBACK TO SAVEPOINT qa_force_fault');await db.query('RELEASE SAVEPOINT qa_force_fault');}
   const result=await forceClose(27);expect(result,JSON.stringify(result)).toMatchObject({success:true,forced:true,expected:25,actual:27,difference:2});
   expect(await shiftState()).toEqual({status:'closed',opening:0,expected:25,actual:27,difference:2});
   expect(await approvalStatus(request)).toBe('consumed');expect(await shiftOps()).toEqual(ops);expect(await revision()).toBe(1);
   expect(await forceClose(27)).toMatchObject({success:false,error:'SHIFT_NOT_OPEN'});
   expect(await revision()).toBe(1);expect(await revision(ids.branchB)).toBe(0);expect(await history()).toEqual(closed);expect(await qty()).toBe(base-2);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_force_shift');await db.query('RELEASE SAVEPOINT qa_force_shift');}
  expect(await revision()).toBe(0);expect(await qty()).toBe(base);
 });
 it('actual configured automatic shift close refuses early/disabled, at due overnight cutoff closes without inventing counted cash',async ctx=>{
  if(!available)return ctx.skip();
  const historical=await history();
  await db.query('SAVEPOINT qa_auto_shift');
  try{
   await db.query("UPDATE public.branch_settings SET business_day_mode='fixed_time',business_day_start='08:00',business_day_end='02:30',auto_close_shift_at_day_end=false WHERE branch_id=$1",[ids.branchA]);
   expect(await autoClose()).toMatchObject({success:true,closed:false,reason:'AUTO_CLOSE_DISABLED'});expect(await revision()).toBe(0);
   await db.query("UPDATE public.branch_settings SET auto_close_shift_at_day_end=true WHERE branch_id=$1",[ids.branchA]);
   const dates=(await db.query<{due:string;active:string}>(`WITH candidates AS (
      SELECT gs::date AS d FROM generate_series(((now() AT TIME ZONE 'Africa/Cairo')::date-3),
       (now() AT TIME ZONE 'Africa/Cairo')::date,interval '1 day') gs)
     SELECT d::text AS due,(d+1)::text AS active FROM candidates WHERE private.business_day_fixed_cutoff($1,d)<=now()
      AND private.business_day_fixed_cutoff($1,d+1)>now() ORDER BY d DESC LIMIT 1`,[ids.branchA])).rows[0];
   await db.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at)
    VALUES($1,$2::date,now()-interval '1 minute',now())
    ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[ids.branchA,dates.active]);
   await db.query("UPDATE public.shifts SET opened_at=now()-interval '1 minute' WHERE id=$1",[ids.shiftA]);
   expect(await autoClose()).toMatchObject({success:true,closed:false,reason:'BUSINESS_DAY_NOT_FINISHED'});
   expect(await revision()).toBe(0);expect((await shiftState()).status).toBe('open');
   await db.query("UPDATE public.business_day_state SET business_date=$2::date,started_at=(($2::date+time '08:00') AT TIME ZONE 'Africa/Cairo') WHERE branch_id=$1",[ids.branchA,dates.due]);
   await db.query("UPDATE public.shifts SET opened_at=(($2::date+time '08:00') AT TIME ZONE 'Africa/Cairo') WHERE id=$1",[ids.shiftA,dates.due]);
   const result=await autoClose();expect(result,JSON.stringify(result)).toMatchObject({success:true,closed:true,business_date:dates.due,actual:null,difference:null});
   expect(await shiftState()).toMatchObject({status:'closed',actual:null,difference:null});expect(await revision()).toBe(1);
   expect(await autoClose()).toMatchObject({success:true,closed:false,reason:'NO_OPEN_SHIFT'});
   expect(await revision()).toBe(1);expect(await history()).toEqual(historical);expect(await revision(ids.branchB)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_auto_shift');await db.query('RELEASE SAVEPOINT qa_auto_shift');}
  expect(await revision()).toBe(0);expect((await shiftState()).status).toBe('open');
 });
 it('actual approved force close waits before native shift lock, unrelated scope independent, rollback restores open shift/approval',async ctx=>{
  if(!available)return ctx.skip();
  const original=await shiftState(),ops=await shiftOps();
  await db.query('SAVEPOINT qa_force_wait_setup');
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  let writing:Promise<Result>|null=null,waiting:Promise<{ok:boolean;error?:unknown}>|null=null,started=false,released=false;
  try{
   const request=await approve(0);
   const dbPid=(await db.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const waiterPid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){
    for(let i=0;i<40;i++){
     const s=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
     if(s.rows[0].waiting)return true;
     await new Promise(resolve=>setTimeout(resolve,25));
    }return false;
   }
   await db.query('SAVEPOINT qa_force_wait');started=true;await db.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   writing=forceClose(0);void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');expect(await writing).toMatchObject({success:true,forced:true});
   expect(await revision()).toBe(1);expect(await approvalStatus(request)).toBe('consumed');
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(error=>({ok:false,error}));
   expect(await waitForLock(waiterPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_force_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});expect(await revision()).toBe(0);
   expect(await shiftState()).toEqual(original);expect(await shiftOps()).toEqual(ops);expect(await approvalStatus(request)).toBe('approved');
  }finally{
   if(writing&&!waiting){await waiter.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(started&&!released)await db.query('ROLLBACK TO SAVEPOINT qa_force_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});await waiter.end();await observer.end();
   await db.query('ROLLBACK TO SAVEPOINT qa_force_wait_setup');await db.query('RELEASE SAVEPOINT qa_force_wait_setup');
  }
  expect(await revision()).toBe(0);
 },30000);
});
