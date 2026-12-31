/**
 * QA only: legacy production-order pending lifecycle and actual completion
 * compatibility evidence. Temporary prospective scope; no runtime deployment.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-fiscal-legacy-production:'+branch;
type Result={success?:boolean;error?:string;detail?:string;order_id?:string;status?:string;required?:number;available?:number};
describe.skipIf(!local)('QA actual legacy production order pending lifecycle',()=>{
 let db:pg.Client,ids:RlsIds,available=false,existing:string;
 const productA=randomUUID(),productB=randomUUID(),rawA=randomUUID(),rawB=randomUUID();
 async function q(sql:string,args:unknown[]=[]){return (await db.query(sql,args)).rows;}
 async function call(actor:string,sql:string,args:unknown[]){
  const r=await runAsPersist(db,actor,sql,args);expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function create(actor:string,product:string,branch:string,wh:string,qty=2){
  return call(actor,"SELECT public.create_production_order($1,$2,$3,$4,NULL,CURRENT_DATE,'QA legacy planned') AS r",[product,branch,wh,qty]);
 }
 async function actualCreate(actor=ids.users.production_manager,product=productA,branch=ids.branchA,wh=ids.whA){
  const r=await create(actor,product,branch,wh);expect(r,JSON.stringify(r)).toMatchObject({success:true});return r.order_id!;
 }
 async function start(actor:string,id:string){return call(actor,'SELECT public.start_production_order($1) AS r',[id]);}
 async function cancel(actor:string,id:string){return call(actor,"SELECT public.cancel_production_order($1,'QA legacy cancelled') AS r",[id]);}
 async function complete(actor:string,id:string){return call(actor,'SELECT public.complete_production_order($1,NULL::jsonb) AS r',[id]);}
 async function status(id:string){return (await q('SELECT status,branch_id,warehouse_id,product_id,quantity::float8 AS qty,created_by,cancel_reason FROM public.production_orders WHERE id=$1',[id]))[0];}
 async function revision(branch=ids.branchA){return Number((await q('SELECT revision FROM private.qa_fiscal_legacy_prod_revision WHERE branch_id=$1',[branch]))[0].revision);}
 async function facts(){return {
   raw:await q('SELECT to_jsonb(i) AS v FROM public.raw_material_inventory i WHERE raw_material_id IN ($1,$2) ORDER BY id',[rawA,rawB]),
   rawBatches:await q('SELECT to_jsonb(b) AS v FROM public.raw_material_batches b WHERE raw_material_id IN ($1,$2) ORDER BY id',[rawA,rawB]),
   output:await q('SELECT to_jsonb(i) AS v FROM public.inventory i WHERE product_id IN ($1,$2) ORDER BY id',[productA,productB]),
   outputBatches:await q('SELECT to_jsonb(b) AS v FROM public.inventory_batches b WHERE product_id IN ($1,$2) ORDER BY id',[productA,productB]),
   ledger:await q('SELECT to_jsonb(l) AS v FROM public.inventory_ledger l WHERE raw_material_id IN ($1,$2) OR product_id IN ($3,$4) ORDER BY id',[rawA,rawB,productA,productB]),
   journals:await q('SELECT to_jsonb(j) AS v FROM public.journal_entries j WHERE branch_id IN ($1,$2) ORDER BY id',[ids.branchA,ids.branchB]),
   history:await q('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id IN ($1,$2) ORDER BY id',[ids.branchA,ids.branchB])
 };}
 async function orderRows(){return q('SELECT to_jsonb(o) AS v FROM public.production_orders o WHERE product_id IN ($1,$2) ORDER BY id',[productA,productB]);}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  await db.query(`UPDATE public.roles SET permissions=permissions||'["production.manage"]'::jsonb WHERE role IN ('production_manager','cashier')`);
  await db.query("UPDATE public.roles SET permissions=permissions-'production.manage' WHERE role='accountant'");
  for(const [product,raw,branch,wh] of [[productA,rawA,ids.branchA,ids.whA],[productB,rawB,ids.branchB,ids.whB]] as const){
   await db.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[wh,branch]);
   await db.query("INSERT INTO public.products(id,name,branch_id,product_type,cost_price,sale_price,is_active) VALUES($1,'QA legacy product',$2,'manufactured',4,20,true)",[product,branch]);
   await db.query("INSERT INTO public.raw_materials(id,code,name,branch_id,default_cost,is_active) VALUES($1,$2,'QA legacy raw',$3,4,true)",[raw,'QA-LEGACY-'+raw,branch]);
   await db.query('INSERT INTO public.raw_material_inventory(raw_material_id,branch_id,quantity,avg_cost) VALUES($1,$2,10,4)',[raw,branch]);
   await db.query("INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type) VALUES($1,$2,$3,$4,10,4,'opening')",[raw,branch,wh,'QA-LEGACY-'+raw]);
   await db.query("INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,entry_type,reference_type) VALUES($1,$2,$3,10,4,40,'adjustment','opening')",[raw,branch,wh]);
   const recipe=(await q("INSERT INTO public.recipes(product_id,branch_id,name,yield_quantity,is_active) VALUES($1,$2,'QA legacy recipe',1,true) RETURNING id",[product,branch]))[0].id;
   await db.query('INSERT INTO public.recipe_items(recipe_id,raw_material_id,quantity,wastage_percent) VALUES($1,$2,2,0)',[recipe,raw]);
  }
  await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
    VALUES($1,CURRENT_DATE-7,'closed',now()-interval '7 days','{"sentinel":"QA legacy A"}'::jsonb),
    ($2,CURRENT_DATE-7,'closed',now()-interval '7 days','{"sentinel":"QA legacy B"}'::jsonb)`,[ids.branchA,ids.branchB]);
  // First use the unmodified canonical legacy order and completion on valid
  // stock and explicitly assigned output warehouse. Preserve actual baseline.
  existing=await actualCreate();const before=await facts(),orders=await orderRows();
  const baseline=await complete(ids.users.production_manager,existing);
  expect(baseline,JSON.stringify(baseline)).toMatchObject({success:false,error:'INSUFFICIENT_RAW',required:4,available:0});
  expect(await facts()).toEqual(before);expect(await orderRows()).toEqual(orders);
  // No private helper bypass or fabricated warehouse. Only pending lifecycle
  // transitions get a positive scope experiment; completion remains blocked.
  await db.query(`
   CREATE TABLE private.qa_fiscal_legacy_prod_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_fiscal_legacy_prod_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_fiscal_legacy_prod_source(p_order uuid) RETURNS jsonb LANGUAGE sql SET search_path=pg_catalog AS $q$
    SELECT jsonb_build_object('branch',o.branch_id,'warehouse',o.warehouse_id,'product',o.product_id)
    FROM public.production_orders o JOIN public.warehouses w ON w.id=o.warehouse_id AND w.branch_id=o.branch_id AND w.is_active
    JOIN public.products p ON p.id=o.product_id AND p.branch_id=o.branch_id AND p.is_active
    WHERE o.id=p_order AND auth.uid() IS NOT NULL AND public.user_may_access_branch(o.branch_id)
   $q$;
   CREATE FUNCTION private.qa_fiscal_legacy_prod_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('qa-fiscal-legacy-production:'||p_branch::text,0));
    PERFORM 1 FROM private.qa_fiscal_legacy_prod_revision WHERE branch_id=p_branch FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'QA_LEGACY_PRODUCTION_SCOPE_ABSENT';END IF;
   END;$q$;
   CREATE FUNCTION private.qa_fiscal_legacy_prod_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
    UPDATE private.qa_fiscal_legacy_prod_revision SET revision=revision+1 WHERE branch_id=p_branch;
    IF NOT FOUND THEN RAISE EXCEPTION 'QA_LEGACY_PRODUCTION_SCOPE_ABSENT';END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_fiscal_legacy_prod_source(uuid),private.qa_fiscal_legacy_prod_lock(uuid),private.qa_fiscal_legacy_prod_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_fiscal_legacy_prod_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  const def=async(sig:string)=>(await q('SELECT pg_get_functiondef($1::regprocedure) AS def',[sig]))[0].def as string;
  function once(s:string,mark:string,replacement:string){expect(s.split(mark).length,mark).toBe(2);return s.replace(mark,replacement);}
  const request=await def('public.create_production_order(uuid,uuid,uuid,numeric,text,date,text)');
  const number="v_number := (public.next_document_number('production_order')->>'number')::text;";
  const createEnd="RETURN jsonb_build_object('success', true, 'order_id', v_order_id,";
  expect(request.indexOf(number)).toBeGreaterThan(request.indexOf("'BRANCH_MISMATCH'"));expect(request.indexOf(number)).toBeGreaterThan(request.indexOf("'NO_RECIPE'"));
  await db.query(once(once(request,number,`IF auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch_id)
      OR NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=p_warehouse_id AND branch_id=p_branch_id AND is_active)
      THEN RETURN jsonb_build_object('success',false,'error','QA_LEGACY_PRODUCTION_SCOPE_UNVERIFIED');END IF;
    PERFORM private.qa_fiscal_legacy_prod_lock(p_branch_id);
    `+number),createEnd,'PERFORM private.qa_fiscal_legacy_prod_touch(p_branch_id);\n    '+createEnd));
  for(const [fn,sig] of [['start_production_order','uuid'],['cancel_production_order','uuid,text']]){
   let s=await def('public.'+fn+'('+sig+')');
   const read='SELECT status INTO v_status FROM public.production_orders WHERE id = p_order_id;';
   const end="RETURN jsonb_build_object('success', true, 'order_id', p_order_id);";
   expect(s.indexOf(read)).toBeGreaterThan(s.indexOf("'NOT_ALLOWED'"));
   s=once(s,'v_status text;','v_status text;\n  v_qa_source jsonb;');
   s=once(s,read,`v_qa_source:=private.qa_fiscal_legacy_prod_source(p_order_id);
    IF v_qa_source IS NULL THEN RETURN jsonb_build_object('success',false,'error','QA_LEGACY_PRODUCTION_SCOPE_UNVERIFIED');END IF;
    PERFORM private.qa_fiscal_legacy_prod_lock((v_qa_source->>'branch')::uuid);
    -- Legacy status reader does not itself use FOR UPDATE. This extra
    -- prospective QA row lock and revalidation is not installed runtime.
    PERFORM 1 FROM public.production_orders WHERE id=p_order_id FOR UPDATE;
    IF v_qa_source IS DISTINCT FROM private.qa_fiscal_legacy_prod_source(p_order_id) THEN RAISE EXCEPTION 'QA_LEGACY_PRODUCTION_SCOPE_CHANGED';END IF;
    `+read);
   s=once(s,end,"PERFORM private.qa_fiscal_legacy_prod_touch((v_qa_source->>'branch')::uuid);\n    "+end);
   await db.query(s);
  }
  let finish=await def('public.complete_production_order(uuid,jsonb)');
  const read='SELECT * INTO v_order FROM public.production_orders WHERE id = p_order_id FOR UPDATE;';
  const end="RETURN jsonb_build_object('success', true, 'order_id', v_order.id,";
  expect(finish.indexOf(read)).toBeGreaterThan(finish.indexOf("'NOT_ALLOWED'"));
  finish=once(finish,'v_order record;','v_order record;\n  v_qa_source jsonb;');
  finish=once(finish,read,`v_qa_source:=private.qa_fiscal_legacy_prod_source(p_order_id);
    IF v_qa_source IS NULL THEN RETURN jsonb_build_object('success',false,'error','QA_LEGACY_PRODUCTION_SCOPE_UNVERIFIED');END IF;
    PERFORM private.qa_fiscal_legacy_prod_lock((v_qa_source->>'branch')::uuid);
    `+read+"\n    IF v_qa_source IS DISTINCT FROM private.qa_fiscal_legacy_prod_source(p_order_id) THEN RAISE EXCEPTION 'QA_LEGACY_PRODUCTION_SCOPE_CHANGED';END IF;");
  finish=once(finish,end,"PERFORM private.qa_fiscal_legacy_prod_touch((v_qa_source->>'branch')::uuid);\n    "+end);
  await db.query(finish);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('actual create/start/cancel invalidates pending scope once per transition, actual completion remains blocked and sibling independent',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.production_manager,b=ids.users.cashier_b,before=await facts(),orders=await orderRows();
  await db.query('SAVEPOINT qa_legacy_prod_effects');
  try{
   expect(await create(ids.users.accountant,productA,ids.branchA,ids.whA)).toMatchObject({success:false,error:'NOT_ALLOWED'});
   expect(await revision()).toBe(0);
   const id=await actualCreate();expect(await status(id)).toMatchObject({status:'planned',branch_id:ids.branchA,warehouse_id:ids.whA,product_id:productA,qty:2,created_by:a});
   expect(await revision()).toBe(1);expect(await start(a,id)).toMatchObject({success:true,order_id:id});expect(await revision()).toBe(2);
   expect(await status(id)).toMatchObject({status:'in_progress'});expect(await start(a,id)).toMatchObject({success:false,error:'INVALID_STATUS'});
   expect(await complete(a,id)).toMatchObject({success:false,error:'INSUFFICIENT_RAW',required:4,available:0});
   expect(await complete(a,id)).toMatchObject({success:false,error:'INSUFFICIENT_RAW',required:4,available:0});expect(await revision()).toBe(2);
   expect(await status(id)).toMatchObject({status:'in_progress'});expect(await facts()).toEqual(before);
   expect(await cancel(a,id)).toMatchObject({success:true,order_id:id});expect(await revision()).toBe(3);
   expect(await status(id)).toMatchObject({status:'cancelled',cancel_reason:'QA legacy cancelled'});
   expect(await cancel(a,id)).toMatchObject({success:false,error:'INVALID_STATUS'});
   expect(await complete(a,id)).toMatchObject({success:false,error:'INVALID_STATUS'});expect(await revision()).toBe(3);
   const other=await actualCreate(b,productB,ids.branchB,ids.whB);
   expect(await start(a,other)).toMatchObject({success:false,error:'QA_LEGACY_PRODUCTION_SCOPE_UNVERIFIED'});expect(await revision(ids.branchB)).toBe(1);
   expect(await cancel(b,other)).toMatchObject({success:true,order_id:other});
   expect(await revision(ids.branchB)).toBe(2);expect(await revision()).toBe(3);expect(await facts()).toEqual(before);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_legacy_prod_effects');await db.query('RELEASE SAVEPOINT qa_legacy_prod_effects');}
  expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);expect(await facts()).toEqual(before);expect(await orderRows()).toEqual(orders);
 });
 it('actual pending create/start/cancel late revision-write fault rolls back document lifecycle; no inventory or journal effects',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.production_manager,before=await facts(),orders=await orderRows();
  await db.query('SAVEPOINT qa_legacy_prod_fault');
  try{
   await db.query(`CREATE FUNCTION private.qa_legacy_prod_fault() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_LEGACY_PRODUCTION_REVISION_WRITE_FAILED';END;$q$;
    CREATE TRIGGER qa_legacy_prod_fault BEFORE UPDATE ON private.qa_fiscal_legacy_prod_revision FOR EACH ROW EXECUTE FUNCTION private.qa_legacy_prod_fault();`);
   for(const result of [await create(a,productA,ids.branchA,ids.whA),await start(a,existing),await cancel(a,existing)])
    expect(result).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_LEGACY_PRODUCTION_REVISION_WRITE_FAILED'});
   expect(await orderRows()).toEqual(orders);expect(await facts()).toEqual(before);expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_legacy_prod_fault');await db.query('RELEASE SAVEPOINT qa_legacy_prod_fault');}
 });
 it('actual pending start waits on prospective authorized source before row lock, unrelated scope free, rollback restores planned',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.production_manager,before=await facts(),orders=await orderRows();
  const blocker=openDb(url!),observer=openDb(url!);await blocker.connect();await observer.connect();await db.query('SAVEPOINT qa_legacy_prod_wait');
  let writing:Promise<Result>|null=null,waiting:Promise<{ok:boolean}>|null=null,released=false;
  try{
   const dbPid=(await q('SELECT pg_backend_pid() AS pid'))[0].pid,blockerPid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){for(let i=0;i<40;i++){if((await observer.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid])).rows[0].waiting)return true;await new Promise(resolve=>setTimeout(resolve,25));}return false;}
   await blocker.query('BEGIN');await blocker.query("SET LOCAL lock_timeout='5s'");await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   await db.query("SET LOCAL lock_timeout='5s'");writing=start(a,existing);void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);expect((await observer.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await blocker.query('ROLLBACK');expect(await writing).toMatchObject({success:true,order_id:existing});expect(await revision()).toBe(1);expect(await status(existing)).toMatchObject({status:'in_progress'});
   await blocker.query('BEGIN');await blocker.query("SET LOCAL lock_timeout='5s'");waiting=blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(()=>({ok:false}));
   expect(await waitForLock(blockerPid)).toBe(true);await db.query('ROLLBACK TO SAVEPOINT qa_legacy_prod_wait');released=true;expect(await waiting).toEqual({ok:true});
   expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);expect(await orderRows()).toEqual(orders);expect(await facts()).toEqual(before);
  }finally{
   if(writing&&!waiting){await blocker.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_legacy_prod_wait').catch(()=>{});
   if(waiting)await waiting;await blocker.query('ROLLBACK').catch(()=>{});await blocker.end();await observer.end();await db.query('RELEASE SAVEPOINT qa_legacy_prod_wait');
  }
 },30000);
});
