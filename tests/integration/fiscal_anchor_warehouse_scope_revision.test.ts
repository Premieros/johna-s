/**
 * QA only: actual warehouse transfer request/revise/preview/approval/rejection.
 * All definitions and fixtures rollback on a disposable local database.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-fiscal-warehouse:'+branch;
type Result={success?:boolean;error?:string;detail?:string;transfer_id?:string;items_saved?:number;status?:string};
describe.skipIf(!local)('QA actual warehouse transfer two-scope lifecycle',()=>{
 let db:pg.Client,ids:RlsIds,available=false,sibling:string,whC:string,whA2:string,existing:string;
 const rawA=randomUUID(),rawC=randomUUID(),rawB=randomUUID(),product=randomUUID();
 async function q(sql:string,args:unknown[]=[]){return (await db.query(sql,args)).rows;}
 async function call(actor:string,sql:string,args:unknown[]){
  await db.query('SAVEPOINT qa_wh_rpc');
  try{
   const r=await runAsPersist(db,actor,sql,args);
   if(r.error){await db.query('ROLLBACK TO SAVEPOINT qa_wh_rpc');await db.query('RESET ROLE');await db.query('RESET app.user_id');}
   expect(r.error).toBeUndefined();return r.rows[0].r as Result;
  }finally{await db.query('RELEASE SAVEPOINT qa_wh_rpc');}
 }
 const rawLine=(qty:number,dest=rawC)=>({item_type:'raw_material',item_id:rawA,destination_item_id:dest,quantity:qty,unit_cost:999});
 const productLine=(qty:number)=>({item_type:'product',item_id:product,destination_item_id:product,quantity:qty,unit_cost:5});
 async function create(actor:string,from:string,to:string,branch:string,items:unknown[]){
  return call(actor,'SELECT public.create_warehouse_transfer($1,$2,$3,$4::jsonb,\'QA transfer\',NULL) AS r',[from,to,branch,JSON.stringify(items)]);
 }
 async function newRaw(qty:number){const r=await create(ids.users.branch_manager,ids.whA,whC,ids.branchA,[rawLine(qty)]);expect(r,JSON.stringify(r)).toMatchObject({success:true});return r.transfer_id!;}
 async function approve(actor:string,id:string){return call(actor,'SELECT public.approve_warehouse_transfer($1) AS r',[id]);}
 async function reject(actor:string,id:string){return call(actor,"SELECT public.reject_warehouse_transfer($1,'QA reject') AS r",[id]);}
 async function preview(actor:string,id:string,items:unknown){return call(actor,'SELECT public.approve_previewed_warehouse_transfer($1,$2::jsonb) AS r',[id,JSON.stringify(items)]);}
 async function revise(actor:string,id:string,old:unknown,items:unknown){return call(actor,'SELECT public.revise_pending_warehouse_transfer($1,$2::jsonb,$3::jsonb) AS r',[id,JSON.stringify(old),JSON.stringify(items)]);}
 async function lines(id:string){return q('SELECT id,quantity::float8 AS quantity FROM public.warehouse_transfer_items WHERE transfer_id=$1 ORDER BY id',[id]);}
 async function expected(id:string){return q('SELECT id,raw_material_id,destination_raw_material_id,product_id,quantity::float8 AS quantity FROM public.warehouse_transfer_items WHERE transfer_id=$1 ORDER BY id',[id]);}
 async function revisions(){const r=await q('SELECT branch_id,revision FROM private.qa_fiscal_wh_revision');const v=new Map(r.map(x=>[x.branch_id,Number(x.revision)]));return [v.get(ids.branchA),v.get(sibling),v.get(ids.branchB)];}
 async function balance(raw:string,branch:string){return Number((await q('SELECT COALESCE(sum(quantity),0) AS qty FROM public.raw_material_inventory WHERE raw_material_id=$1 AND branch_id=$2',[raw,branch]))[0].qty);}
 async function balances(){return [await balance(rawA,ids.branchA),await balance(rawC,sibling),await balance(rawB,ids.branchB)];}
 async function status(id:string){return (await q('SELECT status,approved_by FROM public.warehouse_transfers WHERE id=$1',[id]))[0];}
 async function ledger(id:string){return q("SELECT branch_id,raw_material_id,product_id,quantity::float8 AS quantity,unit_cost::float8 AS cost FROM public.inventory_ledger WHERE reference_type='warehouse_transfer' AND reference_id=$1 ORDER BY quantity,id",[id]);}
 async function frozen(id:string){return q('SELECT source_raw_material_id,destination_raw_material_id,destination_branch_id,unit_cost::float8 AS cost FROM private.raw_transfer_receipt_prices WHERE transfer_id=$1',[id]);}
 async function history(){return q('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id IN ($1,$2,$3) ORDER BY id',[ids.branchA,sibling,ids.branchB]);}
 async function journals(){return q('SELECT to_jsonb(j) AS journal FROM public.journal_entries j WHERE branch_id IN ($1,$2,$3) ORDER BY id',[ids.branchA,sibling,ids.branchB]);}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  const org=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA]))[0].organization_id;
  sibling=(await q("INSERT INTO public.branches(name,organization_id) VALUES('QA same org transfer',$1) RETURNING id",[org]))[0].id;
  whC=(await q("INSERT INTO public.warehouses(name,branch_id,is_active,is_default) VALUES('QA receiver',$1,true,true) RETURNING id",[sibling]))[0].id;
  whA2=(await q("INSERT INTO public.warehouses(name,branch_id,is_active,is_default) VALUES('QA second warehouse',$1,true,false) RETURNING id",[ids.branchA]))[0].id;
  await db.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[ids.whA,ids.branchA]);
  await db.query('SELECT public.seed_account_mappings($1)',[sibling]);
  await db.query(`UPDATE public.roles SET permissions=permissions||'["inventory.transfer.create","inventory.transfer.approve"]'::jsonb WHERE role IN ('branch_manager','cashier')`);
  await db.query('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[ids.users.branch_manager,sibling]);
  for(const [id,branch,price] of [[rawA,ids.branchA,4],[rawC,sibling,0],[rawB,ids.branchB,2]] as const){
   await db.query("INSERT INTO public.raw_materials(id,code,name,branch_id,default_cost,is_active) VALUES($1,$2,'QA transfer raw',$3,$4,true)",[id,'QA-WH-'+id,branch,price]);
  }
  await db.query('INSERT INTO public.raw_material_inventory(raw_material_id,branch_id,quantity,avg_cost) VALUES($1,$2,20,4),($3,$4,6,2)',[rawA,ids.branchA,rawB,ids.branchB]);
  await db.query(`INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type) VALUES
    ($1,$2,$3,'QA-WH-RAW-A',20,4,'opening'),($4,$5,$6,'QA-WH-RAW-B',6,2,'opening')`,[rawA,ids.branchA,ids.whA,rawB,ids.branchB,ids.whB]);
  await db.query(`INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,entry_type,reference_type) VALUES
   ($1,$2,$3,20,4,80,'adjustment','opening'),($4,$5,$6,6,2,12,'adjustment','opening')`,[rawA,ids.branchA,ids.whA,rawB,ids.branchB,ids.whB]);
  await db.query("INSERT INTO public.raw_material_price_events(raw_material_id,branch_id,unit_cost,source,reference_number,priced_at) VALUES($1,$2,7.123456,'pricing','QA receiver price',clock_timestamp()+interval '1 second')",[rawC,sibling]);
  await db.query("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,'QA transfer product',$2,5,10,true)",[product,ids.branchA]);
  await db.query('INSERT INTO public.inventory(product_id,warehouse_id,branch_id,quantity) VALUES($1,$2,$3,5)',[product,ids.whA,ids.branchA]);
  await db.query("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,source_type) VALUES($1,$2,$3,'QA-WH-P',5,5,'opening')",[product,ids.whA,ids.branchA]);
  await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
   VALUES($1,CURRENT_DATE-7,'closed',now()-interval '7 days','{"sentinel":"QA A"}'::jsonb),
   ($2,CURRENT_DATE-7,'closed',now()-interval '7 days','{"sentinel":"QA C"}'::jsonb),
   ($3,CURRENT_DATE-7,'closed',now()-interval '7 days','{"sentinel":"QA B"}'::jsonb)`,[ids.branchA,sibling,ids.branchB]);
  // Canonical pending request predating the QA guard, no stock posted.
  existing=await newRaw(1);
  await db.query(`
   CREATE TABLE private.qa_fiscal_wh_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_fiscal_wh_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_fiscal_wh_scopes(a uuid,b uuid) RETURNS uuid[] LANGUAGE sql SET search_path=pg_catalog AS $q$
    SELECT ARRAY(SELECT DISTINCT x FROM unnest(ARRAY[a,b]) x WHERE x IS NOT NULL ORDER BY x)
   $q$;
   CREATE FUNCTION private.qa_fiscal_wh_source(t uuid) RETURNS uuid[] LANGUAGE sql SET search_path=pg_catalog AS $q$
    SELECT private.qa_fiscal_wh_scopes(w.branch_id,COALESCE(w.to_branch_id,w.branch_id))
    FROM public.warehouse_transfers w WHERE w.id=t AND public.user_may_access_branch(w.branch_id)
     AND public.user_may_access_branch(COALESCE(w.to_branch_id,w.branch_id))
   $q$;
   CREATE FUNCTION private.qa_fiscal_wh_lock(scopes uuid[]) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   DECLARE b uuid;BEGIN
    FOREACH b IN ARRAY scopes LOOP
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-fiscal-warehouse:'||b::text,0));
     PERFORM 1 FROM private.qa_fiscal_wh_revision WHERE branch_id=b FOR UPDATE;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_WH_SCOPE_ABSENT';END IF;
    END LOOP;
   END;$q$;
   CREATE FUNCTION private.qa_fiscal_wh_touch(scopes uuid[]) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   DECLARE b uuid;BEGIN
    FOREACH b IN ARRAY scopes LOOP
     UPDATE private.qa_fiscal_wh_revision SET revision=revision+1 WHERE branch_id=b;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_WH_SCOPE_ABSENT';END IF;
    END LOOP;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_fiscal_wh_scopes(uuid,uuid),private.qa_fiscal_wh_source(uuid),private.qa_fiscal_wh_lock(uuid[]),private.qa_fiscal_wh_touch(uuid[]) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_fiscal_wh_revision(branch_id) VALUES($1),($2),($3)',[ids.branchA,sibling,ids.branchB]);
  const def=async(signature:string)=>(await q('SELECT pg_get_functiondef($1::regprocedure) AS definition',[signature]))[0].definition as string;
  function once(s:string,marker:string,replacement:string){expect(s.split(marker).length,marker).toBe(2);return s.replace(marker,replacement);}
  const request=await def('public.create_warehouse_transfer(uuid,uuid,uuid,jsonb,text,text)');
  const write="v_number := (public.next_document_number('transfer')->>'number')::text;";
  const success="RETURN jsonb_build_object('success', true, 'transfer_id', v_transfer_id,";
  expect(request.indexOf(write)).toBeGreaterThan(request.indexOf("'BRANCH_MISMATCH'"));
  expect(request.indexOf(write)).toBeGreaterThan(request.indexOf("'TRANSFER_UNIT_MISMATCH'"));
  await db.query(once(once(request,write,`PERFORM private.qa_fiscal_wh_lock(private.qa_fiscal_wh_scopes(p_branch_id,v_to_branch_id));
   IF NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=p_from_warehouse_id AND branch_id=p_branch_id AND is_active)
    OR NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=p_to_warehouse_id AND branch_id=v_to_branch_id AND is_active)
    THEN RAISE EXCEPTION 'QA_WH_SCOPE_CHANGED';END IF;
   `+write),success,'PERFORM private.qa_fiscal_wh_touch(private.qa_fiscal_wh_scopes(p_branch_id,v_to_branch_id));\n  '+success));
  const locked='SELECT wt.* INTO v_transfer\n  FROM public.warehouse_transfers wt';
  const found="IF v_transfer.id IS NULL THEN RETURN jsonb_build_object('success', false, 'error', 'TRANSFER_NOT_FOUND'); END IF;";
  for(const fn of ['approve_warehouse_transfer','reject_warehouse_transfer']){
   const signature=fn==='approve_warehouse_transfer'?'uuid':'uuid,text';
   let s=await def('public.'+fn+'('+signature+')');
   const decl='v_transfer record;';
   expect(s.indexOf(locked)).toBeGreaterThan(s.indexOf("public.can_permission('inventory.transfer.approve')"));
   s=once(s,decl,decl+'\n  v_qa_scope uuid[];');
   s=once(s,locked,`v_qa_scope:=private.qa_fiscal_wh_source(p_transfer_id);
    IF v_qa_scope IS NULL THEN RETURN jsonb_build_object('success',false,'error','TRANSFER_NOT_FOUND');END IF;
    PERFORM private.qa_fiscal_wh_lock(v_qa_scope);
    `+locked);
   s=once(s,found,found+"\n  IF v_qa_scope IS DISTINCT FROM private.qa_fiscal_wh_scopes(v_transfer.branch_id,COALESCE(v_transfer.to_branch_id,v_transfer.branch_id)) THEN RAISE EXCEPTION 'QA_WH_SCOPE_CHANGED';END IF;");
   const end="RETURN jsonb_build_object('success', true, 'transfer_id', p_transfer_id";
   s=once(s,end,'PERFORM private.qa_fiscal_wh_touch(v_qa_scope);\n  '+end);await db.query(s);
  }
  const wrapperRead='SELECT * INTO v_transfer\n  FROM public.warehouse_transfers\n  WHERE id=p_transfer_id\n  FOR UPDATE;';
  for(const fn of ['revise_pending_warehouse_transfer','approve_previewed_warehouse_transfer']){
   let s=await def('public.'+fn+(fn==='revise_pending_warehouse_transfer'?'(uuid,jsonb,jsonb)':'(uuid,jsonb)'));
   const decl='v_transfer public.warehouse_transfers%ROWTYPE;';
   expect(s.indexOf(wrapperRead)).toBeGreaterThan(s.indexOf("public.can_permission('inventory.transfer.approve')"));
   s=once(s,decl,decl+'\n  v_qa_scope uuid[];');
   s=once(s,wrapperRead,`v_qa_scope:=private.qa_fiscal_wh_source(p_transfer_id);
    IF v_qa_scope IS NULL THEN
     IF EXISTS(SELECT 1 FROM public.warehouse_transfers WHERE id=p_transfer_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH');END IF;
     RETURN jsonb_build_object('success',false,'error','TRANSFER_NOT_FOUND');
    END IF;
    PERFORM private.qa_fiscal_wh_lock(v_qa_scope);
    `+wrapperRead);
   const recheck="IF v_transfer.status";
   s=once(s,recheck,"IF v_qa_scope IS DISTINCT FROM private.qa_fiscal_wh_scopes(v_transfer.branch_id,COALESCE(v_transfer.to_branch_id,v_transfer.branch_id)) THEN RAISE EXCEPTION 'QA_WH_SCOPE_CHANGED';END IF;\n  "+recheck);
   if(fn==='revise_pending_warehouse_transfer'){
    const end="RETURN jsonb_build_object('success',true,'transfer_id',p_transfer_id,";
    s=once(s,end,'PERFORM private.qa_fiscal_wh_touch(v_qa_scope);\n  '+end);
   }else expect(s).toContain('RETURN public.approve_warehouse_transfer(p_transfer_id);');
   await db.query(s);
  }
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('actual same-org two-sided raw request, revised preview, stale refusal, frozen receiver price and terminal retry',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.branch_manager,old=await history(),j=await journals();
  await db.query('SAVEPOINT qa_wh_effects');
  try{
   expect(await create(ids.users.cashier,ids.whA,whC,ids.branchA,[rawLine(1)])).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
   expect(await create(a,ids.whA,ids.whB,ids.branchA,[rawLine(1,rawB)])).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
   expect(await revisions()).toEqual([0,0,0]);
   const id=await newRaw(5);expect(await revisions()).toEqual([1,1,0]);expect(await balances()).toEqual([20,0,6]);expect(await ledger(id)).toEqual([]);
   const first=await lines(id),oldPreview=await expected(id);
   expect(await revise(a,id,first,[{...first[0],quantity:4}])).toMatchObject({success:true,items_saved:1});expect(await revisions()).toEqual([2,2,0]);
   expect(await revise(a,id,first,[{...first[0],quantity:3}])).toMatchObject({success:false,error:'TRANSFER_ITEMS_CHANGED'});
   expect(await preview(a,id,oldPreview)).toMatchObject({success:false,error:'TRANSFER_ITEMS_CHANGED'});expect(await revisions()).toEqual([2,2,0]);
   expect(await approve(ids.users.cashier,id)).toMatchObject({success:false,error:'TRANSFER_NOT_FOUND'});
   expect(await preview(a,id,await expected(id))).toMatchObject({success:true});
   expect(await revisions()).toEqual([3,3,0]);expect(await balances()).toEqual([16,4,6]);expect(await status(id)).toMatchObject({status:'approved',approved_by:a});
   expect(await ledger(id)).toEqual([
    {branch_id:ids.branchA,raw_material_id:rawA,product_id:null,quantity:-4,cost:4},
    {branch_id:sibling,raw_material_id:rawC,product_id:null,quantity:4,cost:7.123456}]);
   expect(await frozen(id)).toEqual([{source_raw_material_id:rawA,destination_raw_material_id:rawC,destination_branch_id:sibling,cost:7.123456}]);
   expect(await approve(a,id)).toMatchObject({success:false,error:'INVALID_STATUS'});
   expect(await revisions()).toEqual([3,3,0]);expect(await balances()).toEqual([16,4,6]);
   const rejected=await newRaw(1);expect(await reject(a,rejected)).toMatchObject({success:true});expect(await revisions()).toEqual([5,5,0]);
   expect(await status(rejected)).toMatchObject({status:'rejected',approved_by:a});expect(await ledger(rejected)).toEqual([]);expect(await frozen(rejected)).toEqual([]);
   expect(await balances()).toEqual([16,4,6]);expect(await history()).toEqual(old);expect(await journals()).toEqual(j);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_wh_effects');await db.query('RELEASE SAVEPOINT qa_wh_effects');}
  expect(await revisions()).toEqual([0,0,0]);expect(await balances()).toEqual([20,0,6]);
 });
 it('actual same-branch product movement touches one scope; injected final two-scope revision fault rolls back inventory and receiver evidence',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.branch_manager,old=await history(),j=await journals();
  await db.query('SAVEPOINT qa_wh_fault_setup');
  try{
   const p=await create(a,ids.whA,whA2,ids.branchA,[productLine(2)]);expect(p.success).toBe(true);
   expect(await approve(a,p.transfer_id!)).toMatchObject({success:true});expect(await revisions()).toEqual([2,0,0]);
   expect(await q('SELECT warehouse_id,quantity::float8 AS qty FROM public.inventory WHERE product_id=$1 ORDER BY quantity DESC',[product])).toEqual([{warehouse_id:ids.whA,qty:3},{warehouse_id:whA2,qty:2}]);
   const id=await newRaw(2),original=await lines(id),header=await status(id);
   const prior=await revisions();expect(prior).toEqual([3,1,0]);
   await db.query('SAVEPOINT qa_wh_fault');
   try{
    await db.query(`CREATE FUNCTION private.qa_wh_revision_fault() RETURNS trigger LANGUAGE plpgsql AS $q$
      BEGIN RAISE EXCEPTION 'QA_WH_REVISION_WRITE_FAILED';END;$q$;
      CREATE TRIGGER qa_wh_revision_fault BEFORE UPDATE ON private.qa_fiscal_wh_revision FOR EACH ROW EXECUTE FUNCTION private.qa_wh_revision_fault();`);
    expect(await approve(a,id)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_WH_REVISION_WRITE_FAILED'});
    expect(await status(id)).toEqual(header);expect(await lines(id)).toEqual(original);expect(await ledger(id)).toEqual([]);expect(await frozen(id)).toEqual([]);
    expect(await balances()).toEqual([20,0,6]);expect(await revisions()).toEqual(prior);
   }finally{await db.query('ROLLBACK TO SAVEPOINT qa_wh_fault');await db.query('RELEASE SAVEPOINT qa_wh_fault');}
   expect(await approve(a,id)).toMatchObject({success:true});expect(await revisions()).toEqual([4,2,0]);expect(await balances()).toEqual([18,2,6]);
   expect(await history()).toEqual(old);expect(await journals()).toEqual(j);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_wh_fault_setup');await db.query('RELEASE SAVEPOINT qa_wh_fault_setup');}
  expect(await revisions()).toEqual([0,0,0]);expect(await balances()).toEqual([20,0,6]);
 });
 it('actual preview approval waits for destination scope before native header/stock effects, holds both scopes, rollback leaves original pending and unrelated free',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.branch_manager,old=await history(),previewRows=await expected(existing);
  const blocker=openDb(url!),observer=openDb(url!);await blocker.connect();await observer.connect();
  await db.query('SAVEPOINT qa_wh_wait');
  let writing:Promise<Result>|null=null,waiting:Promise<{ok:boolean}>|null=null,released=false;
  try{
   const dbPid=(await q('SELECT pg_backend_pid() AS pid'))[0].pid,blockerPid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){for(let i=0;i<40;i++){if((await observer.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid])).rows[0].waiting)return true;await new Promise(resolve=>setTimeout(resolve,25));}return false;}
   await blocker.query('BEGIN');await blocker.query("SET LOCAL lock_timeout='5s'");
   await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(sibling)]);
   await db.query("SET LOCAL lock_timeout='5s'");writing=preview(a,existing,previewRows);void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await blocker.query('ROLLBACK');expect(await writing).toMatchObject({success:true});expect(await revisions()).toEqual([1,1,0]);expect(await balances()).toEqual([19,1,6]);
   for(const branch of [ids.branchA,sibling])expect((await observer.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(branch)])).rows[0].available).toBe(false);
   await blocker.query('BEGIN');await blocker.query("SET LOCAL lock_timeout='5s'");waiting=blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(()=>({ok:false}));
   expect(await waitForLock(blockerPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_wh_wait');released=true;expect(await waiting).toEqual({ok:true});
   expect(await revisions()).toEqual([0,0,0]);expect(await status(existing)).toMatchObject({status:'pending',approved_by:null});
   expect(await ledger(existing)).toEqual([]);expect(await frozen(existing)).toEqual([]);expect(await balances()).toEqual([20,0,6]);expect(await history()).toEqual(old);
  }finally{
   if(writing&&!waiting){await blocker.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_wh_wait').catch(()=>{});
   if(waiting)await waiting;await blocker.query('ROLLBACK').catch(()=>{});await blocker.end();await observer.end();await db.query('RELEASE SAVEPOINT qa_wh_wait');
  }
 },30000);
});
