/**
 * Actual manual shift open/normal close/authorized override, scope-first native QA only.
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
const scope=(branch:string)=>'qa-source-first-shift:'+branch;
type Result={success?:boolean;next_shift_id?:string;idempotent_replay?:boolean;sale_id?:string;invoice_number?:string;error?:string;split?:boolean};

describe.skipIf(!local)('QA actual shift lifecycle scope-first revisions, never installed',()=>{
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
   CREATE TABLE private.qa_shift_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_shift_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_shift_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-source-first-shift:'||p_branch::text,0));
     PERFORM 1 FROM private.qa_shift_revision WHERE branch_id=p_branch FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_SHIFT_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   CREATE FUNCTION private.qa_shift_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     UPDATE private.qa_shift_revision SET revision=revision+1 WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_SHIFT_SCOPE_NOT_INITIALIZED'; END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_shift_lock(uuid),private.qa_shift_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_shift_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  // Existing policy probe must not count as operational work (as in the
  // canonical shift lifecycle fixture). Actual open orders are created below.
  await db.query("UPDATE public.orders SET payment_status='paid',payment_at=now() WHERE id=$1",[ids.rows.orders.own]);
  await db.query(`
   CREATE FUNCTION private.qa_shift_source(p_shift uuid) RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   DECLARE b uuid;
   BEGIN
     SELECT branch_id INTO b FROM public.shifts WHERE id=p_shift;
     IF b IS NOT NULL AND auth.uid() IS NOT NULL AND (public.is_pos_admin() OR public.user_may_access_branch(b)) THEN
       PERFORM private.qa_shift_lock(b);RETURN b;
     END IF;
     RETURN NULL;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_shift_source(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  const openDef=(await db.query<{definition:string}>("SELECT pg_get_functiondef('public.open_shift(uuid,numeric,text)'::regprocedure) AS definition")).rows[0].definition;
  const openLock='PERFORM pg_advisory_xact_lock(hashtext(p_branch_id::text)::bigint);';
  const opened="RETURN jsonb_build_object(\n    'success', true,\n    'shift_id', v_shift_id,";
  expect(openDef.split(openLock).length).toBe(2);expect(openDef.split(opened).length).toBe(2);
  expect(openDef.indexOf(openLock)).toBeGreaterThan(openDef.indexOf("'BRANCH_MISMATCH'"));
  await db.query(openDef.replace(openLock,'PERFORM private.qa_shift_lock(p_branch_id);\n  '+openLock)
   .replace(opened,'PERFORM private.qa_shift_touch(p_branch_id);\n  '+opened));
  const specs=[
   {sig:'public.close_shift(uuid,numeric,text)',
    read:"SELECT * INTO v_shift FROM public.shifts s\n  WHERE s.id=p_shift_id AND (public.is_pos_admin() OR public.user_may_access_branch(s.branch_id)) FOR UPDATE;",
    checked:"SELECT count(*)::int,count(DISTINCT o.table_id) FILTER(WHERE o.table_id IS NOT NULL)::int",
    success:"RETURN jsonb_build_object('success',true,'shift_id',p_shift_id,'expected',v_expected,"},
   {sig:'public.close_shift_with_open_orders(uuid,numeric,text)',
    read:"SELECT s.*\n  INTO v_shift\n  FROM public.shifts s\n  WHERE s.id=p_shift_id\n    AND (public.is_pos_admin() OR public.user_may_access_branch(s.branch_id))\n  FOR UPDATE;",
    checked:"PERFORM pg_advisory_xact_lock(hashtext(v_shift.branch_id::text)::bigint);",
    success:"RETURN jsonb_build_object(\n    'success',true,\n    'shift_id',p_shift_id,"}
  ];
  for(const spec of specs){
   const def=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[spec.sig])).rows[0].definition;
   expect(def.split('DECLARE\n').length).toBe(2);
   for(const marker of [spec.read,spec.checked,spec.success])expect(def.split(marker).length,spec.sig+' '+marker).toBe(2);
   expect(def.indexOf(spec.read)).toBeLessThan(def.indexOf(spec.checked));expect(def.indexOf(spec.checked)).toBeGreaterThan(def.indexOf("'NOT_YOUR_SHIFT'"));
   await db.query(def.replace('DECLARE\n','DECLARE\n  v_qa_scope uuid;\n')
    .replace(spec.read,'v_qa_scope:=private.qa_shift_source(p_shift_id);\n  '+spec.read)
    .replace(spec.checked,"IF v_qa_scope IS DISTINCT FROM v_shift.branch_id THEN RAISE EXCEPTION 'QA_SHIFT_SCOPE_CHANGED'; END IF;\n  "+spec.checked)
    .replace(spec.success,'PERFORM private.qa_shift_touch(v_shift.branch_id);\n  '+spec.success));
  }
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
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_shift_revision WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function qty(){
  return Number((await db.query<{qty:string}>('SELECT COALESCE(sum(quantity),0)::text AS qty FROM public.inventory_unit_batches WHERE unit_id=$1 AND branch_id=$2 AND warehouse_id=$3',[unit,ids.branchA,ids.whA])).rows[0].qty);
 }
 async function history(){
  return (await db.query('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date,id',[ids.branchA])).rows;
 }
 async function open(){
  const r=await runAsPersist(db,ids.users.cashier,"SELECT public.open_shift($1,123,'QA new shift') AS r",[ids.branchA]);
  expect(r.error).toBeUndefined();return r.rows[0].r as {success:boolean;shift_id:string;already_open:boolean};
 }
 async function close(id:string,amount:number|null=null,override=false){
  const fn=override?'close_shift_with_open_orders':'close_shift';
  const r=await runAsPersist(db,override?ids.users.super_admin:ids.users.cashier,`SELECT public.${fn}($1,$2,'QA counted drawer') AS r`,[id,amount]);
  expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function shiftState(id:string){
  return (await db.query('SELECT status,opening_amount::float8 AS opening,expected_amount::float8 AS expected,actual_amount::float8 AS actual,difference::float8 AS difference FROM public.shifts WHERE id=$1',[id])).rows[0];
 }
 async function expected(id:string){
  return Number((await db.query<{n:string}>('SELECT public._compute_shift_expected_cash($1)::text AS n',[id])).rows[0].n);
 }
 async function shiftOps(id:string){
  return (await db.query('SELECT operation_type,payment_method,amount::float8 AS amount,reference_id FROM public.shift_operations WHERE shift_id=$1 ORDER BY id',[id])).rows;
 }
 it('actual shared open retry is unchanged, normal close counts cash not card, next shift starts zero and duplicate close does not advance',async ctx=>{
  if(!available)return ctx.skip();
  const closed=await history(),base=await qty();
  await db.query('SAVEPOINT qa_shift_normal');
  try{
   expect(await open()).toMatchObject({success:true,already_open:true,shift_id:ids.shiftA});expect(await revision()).toBe(0);
   const before=await expected(ids.shiftA);
   const cash=await pay('shift-cash:'+randomUUID(),'QA-SHIFT-CASH-'+randomUUID());expect(cash).toMatchObject({success:true});
   const mixed=await pay('shift-split:'+randomUUID(),'QA-SHIFT-SPLIT-'+randomUUID(),true);expect(mixed).toMatchObject({success:true,split:true});
   expect(await expected(ids.shiftA)).toBe(before+25);
   const amount=await expected(ids.shiftA),counted=amount+2,ops=await shiftOps(ids.shiftA);
   const result=await close(ids.shiftA,counted);expect(result,JSON.stringify(result)).toMatchObject({success:true,expected:amount,actual:counted,difference:2});
   expect(await shiftState(ids.shiftA)).toEqual({status:'closed',opening:0,expected:amount,actual:counted,difference:2});
   expect(await shiftOps(ids.shiftA)).toEqual(ops);expect(await revision()).toBe(1);
   expect(await close(ids.shiftA,counted)).toMatchObject({success:false,error:'SHIFT_CLOSED'});expect(await revision()).toBe(1);
   const next=await open();expect(next).toMatchObject({success:true,already_open:false});
   expect(next.shift_id).not.toBe(ids.shiftA);expect((await shiftState(next.shift_id)).opening).toBe(0);
   expect(await shiftOps(next.shift_id)).toMatchObject([{operation_type:'opening',payment_method:'cash',amount:0}]);
   expect(await revision()).toBe(2);expect(await open()).toMatchObject({success:true,already_open:true,shift_id:next.shift_id});expect(await revision()).toBe(2);
   expect(await revision(ids.branchB)).toBe(0);expect(await history()).toEqual(closed);expect(await qty()).toBe(base-2);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_shift_normal');await db.query('RELEASE SAVEPOINT qa_shift_normal');}
  expect(await revision()).toBe(0);expect(await qty()).toBe(base);
 });
 it('normal close refuses unresolved order, existing authorized override preserves order and opens successor with one revision',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_shift_override');
  try{
   const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
   const created=await runAsPersist(db,ids.users.cashier,"SELECT public.create_order($1,'takeaway',NULL,NULL,NULL,NULL,$2::jsonb,20,0,'amount',0,20,$3) AS r",[ids.branchA,items,ids.users.cashier]);
   expect(created.error).toBeUndefined();expect(created.rows[0].r).toMatchObject({success:true});
   const order=(created.rows[0].r as {order_id:string}).order_id;
   const original=(await db.query('SELECT to_jsonb(o) AS original FROM public.orders o WHERE id=$1',[order])).rows;
   expect(await close(ids.shiftA)).toMatchObject({success:false,error:'OPEN_ORDERS_BLOCK_SHIFT_CLOSE'});
   expect(await revision()).toBe(0);expect((await shiftState(ids.shiftA)).status).toBe('open');
   const result=await close(ids.shiftA,null,true);
   expect(result,JSON.stringify(result)).toMatchObject({success:true,open_orders_preserved:true,next_shift_opening_amount:0});
   const next=result.next_shift_id!;
   expect(next).toBeTruthy();expect(next).not.toBe(ids.shiftA);
   expect((await shiftState(ids.shiftA)).status).toBe('closed');expect(await shiftState(next)).toMatchObject({status:'open',opening:0});
   expect((await db.query('SELECT to_jsonb(o) AS original FROM public.orders o WHERE id=$1',[order])).rows).toEqual(original);
   expect(await revision()).toBe(1);expect(await open()).toMatchObject({success:true,already_open:true,shift_id:next});expect(await revision()).toBe(1);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_shift_override');await db.query('RELEASE SAVEPOINT qa_shift_override');}
  expect(await revision()).toBe(0);expect((await shiftState(ids.shiftA)).status).toBe('open');
 });
 it('injected revision persistence failure rolls back actual normal counted close',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT qa_shift_fault');
  try{
   const prior=await shiftState(ids.shiftA),ops=await shiftOps(ids.shiftA),closed=await history();
   await db.query(`CREATE FUNCTION private.qa_shift_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_SHIFT_REVISION_WRITE_FAILED'; END;$q$;
    CREATE TRIGGER qa_shift_failure BEFORE UPDATE ON private.qa_shift_revision FOR EACH ROW EXECUTE FUNCTION private.qa_shift_failure();`);
   expect(await close(ids.shiftA)).toMatchObject({success:false,error:'UNKNOWN_ERROR',detail:'QA_SHIFT_REVISION_WRITE_FAILED'});
   expect(await shiftState(ids.shiftA)).toEqual(prior);expect(await shiftOps(ids.shiftA)).toEqual(ops);expect(await history()).toEqual(closed);expect(await revision()).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_shift_fault');await db.query('RELEASE SAVEPOINT qa_shift_fault');}
 });
 it('actual normal shift close waits before shift row lock; unrelated branch independent; rollback preserves open shift and prior operations',async ctx=>{
  if(!available)return ctx.skip();
  const prior=await shiftState(ids.shiftA),ops=await shiftOps(ids.shiftA);
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  let writing:Promise<Result>|null=null,waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false;
  try{
   const dbPid=(await db.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const waiterPid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){
    for(let i=0;i<40;i++){
     const s=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
     if(s.rows[0].waiting)return true;
     await new Promise(resolve=>setTimeout(resolve,25));
    }return false;
   }
   await db.query('SAVEPOINT qa_shift_wait');await db.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   await waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   writing=close(ids.shiftA);void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await waiter.query('ROLLBACK');expect(await writing).toMatchObject({success:true});
   expect(await revision()).toBe(1);expect((await shiftState(ids.shiftA)).status).toBe('closed');
   await waiter.query('BEGIN');await waiter.query("SET LOCAL lock_timeout='5s'");
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(error=>({ok:false,error}));
   expect(await waitForLock(waiterPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_shift_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});expect(await revision()).toBe(0);expect(await shiftState(ids.shiftA)).toEqual(prior);expect(await shiftOps(ids.shiftA)).toEqual(ops);
  }finally{
   if(writing&&!waiting){await waiter.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_shift_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});await waiter.end();await observer.end();
   await db.query('RELEASE SAVEPOINT qa_shift_wait');
  }
 },30000);
});
