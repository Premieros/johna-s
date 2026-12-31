/**
 * QA only: actual public manual inventory-unit production, exact scope and
 * valuation. All definitions and synthetic stock rollback on local CI.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-fiscal-production:'+branch;
describe.skipIf(!local)('QA actual manual inventory-unit production scope',()=>{
 let db:pg.Client,ids:RlsIds,available=false;
 const rawA=randomUUID(),rawB=randomUUID(),manufacturedA=randomUUID(),manufacturedB=randomUUID(),component=randomUUID(),productA=randomUUID(),decoyB=randomUUID();
 async function q(sql:string,args:unknown[]=[]){return (await db.query(sql,args)).rows;}
 async function produce(actor:string,unit:string,qty:number,wh:string,branch:string,notes='QA manufacturing'){
  await db.query('SAVEPOINT qa_production_rpc');
  try{
   const r=await runAsPersist(db,actor,'SELECT public.produce_inventory_unit($1,$2,$3,$4,$5) AS id',[unit,qty,wh,branch,notes]);
   if(r.error){await db.query('ROLLBACK TO SAVEPOINT qa_production_rpc');await db.query('RESET ROLE');await db.query('RESET app.user_id');}
   return r;
  }finally{await db.query('RELEASE SAVEPOINT qa_production_rpc');}
 }
 async function succeed(actor:string,unit:string,qty:number,wh:string,branch:string){
  const r=await produce(actor,unit,qty,wh,branch);expect(r.error).toBeUndefined();expect(r.rows[0].id).toBeTruthy();return r.rows[0].id as string;
 }
 async function revision(branch=ids.branchA){return Number((await q('SELECT revision FROM private.qa_fiscal_production_revision WHERE branch_id=$1',[branch]))[0].revision);}
 async function rawQty(raw:string,branch:string){return Number((await q('SELECT quantity FROM public.raw_material_inventory WHERE raw_material_id=$1 AND branch_id=$2',[raw,branch]))[0].quantity);}
 async function unitQty(unit:string,branch:string,wh:string){return Number((await q('SELECT COALESCE(sum(quantity),0) AS qty FROM public.inventory_unit_batches WHERE unit_id=$1 AND branch_id=$2 AND warehouse_id=$3',[unit,branch,wh]))[0].qty);}
 async function state(){return {
   raw:[await rawQty(rawA,ids.branchA),await rawQty(rawB,ids.branchB)],
   rawBatches:await q('SELECT id,quantity::float8 AS qty,unit_cost::float8 AS cost FROM public.raw_material_batches WHERE raw_material_id IN ($1,$2) ORDER BY id',[rawA,rawB]),
   unitBatches:await q('SELECT id,unit_id,quantity::float8 AS qty,unit_cost::float8 AS cost FROM public.inventory_unit_batches WHERE unit_id IN ($1,$2,$3) ORDER BY id',[manufacturedA,manufacturedB,component]),
   unitCosts:await q('SELECT id,cost_price::float8 AS cost FROM public.inventory_units WHERE id IN ($1,$2,$3) ORDER BY id',[manufacturedA,manufacturedB,component]),
   productCosts:await q('SELECT id,cost_price::float8 AS cost FROM public.products WHERE id IN ($1,$2) ORDER BY id',[productA,decoyB]),
   ledger:await q("SELECT to_jsonb(l) AS v FROM public.inventory_ledger l WHERE raw_material_id IN ($1,$2) ORDER BY id",[rawA,rawB]),
   unitEntries:await q('SELECT to_jsonb(e) AS v FROM public.inventory_unit_entries e WHERE unit_id IN ($1,$2,$3) ORDER BY id',[manufacturedA,manufacturedB,component]),
   production:await q('SELECT to_jsonb(p) AS v FROM public.inventory_unit_productions p WHERE unit_id IN ($1,$2) ORDER BY id',[manufacturedA,manufacturedB]),
   journals:await journals(),history:await history()
 };}
 async function history(){return q('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id IN ($1,$2) ORDER BY id',[ids.branchA,ids.branchB]);}
 async function journals(){return q('SELECT to_jsonb(j) AS v FROM public.journal_entries j WHERE branch_id IN ($1,$2) ORDER BY id',[ids.branchA,ids.branchB]);}
 async function prod(id:string){return (await q('SELECT unit_id,branch_id,warehouse_id,quantity::float8 AS qty,total_cost::float8 AS cost,status,created_by FROM public.inventory_unit_productions WHERE id=$1',[id]))[0];}
 async function rawEntries(id:string){return q("SELECT raw_material_id,branch_id,warehouse_id,quantity::float8 AS qty,unit_cost::float8 AS cost,total_cost::float8 AS amount FROM public.inventory_ledger WHERE reference_type='production' AND reference_id=$1 ORDER BY id",[id]);}
 async function unitEntries(id:string){return q("SELECT unit_id,branch_id,warehouse_id,quantity::float8 AS qty,unit_cost::float8 AS cost,entry_type FROM public.inventory_unit_entries WHERE reference_type='production' AND reference_id=$1 ORDER BY quantity,unit_cost,id",[id]);}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  // Explicit synthetic fixture capabilities; no changes to actual app grants.
  await db.query(`UPDATE public.roles SET permissions=permissions||'["production.manage"]'::jsonb WHERE role IN ('production_manager','cashier')`);
  await db.query("UPDATE public.roles SET permissions=permissions-'production.manage' WHERE role='accountant'");
  for(const [raw,branch,wh,qty,cost] of [[rawA,ids.branchA,ids.whA,10,4],[rawB,ids.branchB,ids.whB,6,2]] as const){
   await db.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[wh,branch]);
   await db.query("INSERT INTO public.raw_materials(id,code,name,branch_id,default_cost,is_active) VALUES($1,$2,'QA production raw',$3,$4,true)",[raw,'QA-PROD-'+raw,branch,cost]);
   await db.query('INSERT INTO public.raw_material_inventory(raw_material_id,branch_id,quantity,avg_cost) VALUES($1,$2,$3,$4)',[raw,branch,qty,cost]);
   await db.query("INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type) VALUES($1,$2,$3,$4,$5,$6,'opening')",[raw,branch,wh,'QA-PROD-'+raw,qty,cost]);
   await db.query("INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,entry_type,reference_type) VALUES($1,$2,$3,$4,$5,$4::numeric*$5::numeric,'adjustment','opening')",[raw,branch,wh,qty,cost]);
  }
  await db.query(`INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES
    ($1,$4,'QA manufactured A','manufactured',$7,99,30,true),
    ($2,$5,'QA manufactured B','manufactured',$8,99,10,true),
    ($3,$6,'QA ready component','ready',$7,4,10,true)`,
    [manufacturedA,manufacturedB,component,'QA-UNIT-'+manufacturedA,'QA-UNIT-'+manufacturedB,'QA-UNIT-'+component,ids.branchA,ids.branchB]);
  await db.query(`INSERT INTO public.inventory_unit_recipes(unit_id,raw_material_id,quantity,wastage_percent) VALUES($1,$3,2,0),($2,$4,1,0)`,[manufacturedA,manufacturedB,rawA,rawB]);
  await db.query('INSERT INTO public.inventory_unit_recipe_units(unit_id,component_unit_id,quantity,wastage_percent) VALUES($1,$2,1,0)',[manufacturedA,component]);
  await db.query(`INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,created_at) VALUES
   ($1,$2,$3,'QA-COMP-1',1,3,now()-interval '2 days'),($1,$2,$3,'QA-COMP-2',3,5,now()-interval '1 day')`,[component,ids.branchA,ids.whA]);
  await db.query(`INSERT INTO public.products(id,name,branch_id,product_type,cost_price,sale_price,is_active) VALUES
    ($1,'QA manufactured A',$3,'manufactured',99,30,true),($2,'QA manufactured A',$4,'manufactured',88,30,true)`,[productA,decoyB,ids.branchA,ids.branchB]);
  await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
   VALUES($1,CURRENT_DATE-7,'closed',now()-interval '7 days','{"sentinel":"QA production A"}'::jsonb),
   ($2,CURRENT_DATE-7,'closed',now()-interval '7 days','{"sentinel":"QA production B"}'::jsonb)`,[ids.branchA,ids.branchB]);
  await db.query(`
   CREATE TABLE private.qa_fiscal_production_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_fiscal_production_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_fiscal_production_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('qa-fiscal-production:'||p_branch::text,0));
    PERFORM 1 FROM private.qa_fiscal_production_revision WHERE branch_id=p_branch FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'QA_PRODUCTION_SCOPE_ABSENT';END IF;
   END;$q$;
   CREATE FUNCTION private.qa_fiscal_production_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
    UPDATE private.qa_fiscal_production_revision SET revision=revision+1 WHERE branch_id=p_branch;
    IF NOT FOUND THEN RAISE EXCEPTION 'QA_PRODUCTION_SCOPE_ABSENT';END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_fiscal_production_lock(uuid),private.qa_fiscal_production_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_fiscal_production_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  const signature='public.produce_inventory_unit(uuid,numeric,uuid,uuid,text)';
  const s=(await q('SELECT pg_get_functiondef($1::regprocedure) AS def',[signature]))[0].def as string;
  const decl="DECLARE\n  v_is_service_role boolean";
  const delegate='RETURN public._produce_inventory_unit_internal(\n    p_unit_id,p_quantity,p_warehouse_id,p_branch_id,p_notes,false\n  );';
  for(const marker of [decl,delegate])expect(s.split(marker).length,marker).toBe(2);
  for(const marker of ["can_permission('production.manage')",'user_may_access_branch(p_branch_id)',"'WAREHOUSE_NOT_FOUND'"])expect(s.indexOf(delegate)).toBeGreaterThan(s.indexOf(marker));
  // Only the actual authorized public manual entrypoint. The private automatic
  // sale-production leaf is unchanged; it belongs to the sale writer family.
  await db.query(s.replace(decl,'DECLARE\n  v_qa_id uuid;\n  v_is_service_role boolean').replace(delegate,`PERFORM private.qa_fiscal_production_lock(p_branch_id);
    IF NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=p_warehouse_id AND branch_id=p_branch_id AND is_active) THEN
      RAISE EXCEPTION 'QA_PRODUCTION_SCOPE_CHANGED';END IF;
    v_qa_id:=public._produce_inventory_unit_internal(p_unit_id,p_quantity,p_warehouse_id,p_branch_id,p_notes,false);
    IF v_qa_id IS NULL THEN RAISE EXCEPTION 'QA_PRODUCTION_ID_ABSENT';END IF;
    PERFORM private.qa_fiscal_production_touch(p_branch_id);
    RETURN v_qa_id;`));
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('actual authorized manual production consumes both raw and component layers once and values exact output; independent branch',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.production_manager,b=ids.users.cashier_b,old=await history(),j=await journals();
  await db.query('SAVEPOINT qa_prod_effects');
  try{
   expect((await produce(ids.users.accountant,manufacturedA,1,ids.whA,ids.branchA)).error).toContain('PRODUCTION_NOT_ALLOWED');
   expect((await produce(a,manufacturedB,1,ids.whB,ids.branchB)).error).toContain('BRANCH_ACCESS_DENIED');
   expect((await produce(a,manufacturedA,1,ids.whB,ids.branchA)).error).toContain('WAREHOUSE_NOT_FOUND');
   expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);
   const id=await succeed(a,manufacturedA,2,ids.whA,ids.branchA);
   expect(await prod(id)).toEqual({unit_id:manufacturedA,branch_id:ids.branchA,warehouse_id:ids.whA,qty:2,cost:24,status:'completed',created_by:a});
   expect(await rawEntries(id)).toEqual([{raw_material_id:rawA,branch_id:ids.branchA,warehouse_id:ids.whA,qty:-4,cost:4,amount:-16}]);
   expect(await unitEntries(id)).toEqual([
    {unit_id:component,branch_id:ids.branchA,warehouse_id:ids.whA,qty:-1,cost:3,entry_type:'production_consumption'},
    {unit_id:component,branch_id:ids.branchA,warehouse_id:ids.whA,qty:-1,cost:5,entry_type:'production_consumption'},
    {unit_id:manufacturedA,branch_id:ids.branchA,warehouse_id:ids.whA,qty:2,cost:12,entry_type:'production'}]);
   expect(await rawQty(rawA,ids.branchA)).toBe(6);expect(await unitQty(component,ids.branchA,ids.whA)).toBe(2);expect(await unitQty(manufacturedA,ids.branchA,ids.whA)).toBe(2);
   expect(await revision()).toBe(1);expect(await revision(ids.branchB)).toBe(0);
   expect((await q('SELECT cost_price::float8 AS cost FROM public.products WHERE id=$1',[productA]))[0].cost).toBe(12);
   expect((await q('SELECT cost_price::float8 AS cost FROM public.products WHERE id=$1',[decoyB]))[0].cost).toBe(88);
   expect(await rawQty(rawB,ids.branchB)).toBe(6);
   const other=await succeed(b,manufacturedB,1,ids.whB,ids.branchB);expect(other).not.toBe(id);
   expect(await prod(other)).toMatchObject({unit_id:manufacturedB,branch_id:ids.branchB,qty:1,cost:2,created_by:b});
   expect(await rawQty(rawB,ids.branchB)).toBe(5);expect(await unitQty(manufacturedB,ids.branchB,ids.whB)).toBe(1);
   expect(await revision()).toBe(1);expect(await revision(ids.branchB)).toBe(1);expect(await rawQty(rawA,ids.branchA)).toBe(6);
   expect(await history()).toEqual(old);expect(await journals()).toEqual(j);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_prod_effects');await db.query('RELEASE SAVEPOINT qa_prod_effects');}
  expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);expect(await rawQty(rawA,ids.branchA)).toBe(10);expect(await unitQty(component,ids.branchA,ids.whA)).toBe(4);expect(await unitQty(manufacturedA,ids.branchA,ids.whA)).toBe(0);
 });
 it('actual shortage and final revision-write fault roll back all source and output data; subsequent explicit valid request makes one effect',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.production_manager,before=await state();
  await db.query('SAVEPOINT qa_prod_fault_setup');
  try{
   expect((await produce(a,manufacturedA,5,ids.whA,ids.branchA)).error).toContain('INSUFFICIENT_COMPONENT_UNIT_STOCK');
   // Actual raw shortage with enough component: lower only raw fixture here
   // by requesting B excessive raw; no negative-stock mode is used.
   expect((await produce(ids.users.cashier_b,manufacturedB,7,ids.whB,ids.branchB)).error).toContain('INSUFFICIENT_RAW_MATERIAL_STOCK');
   expect(await state()).toEqual(before);expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);
   await db.query('SAVEPOINT qa_prod_fault');
   try{
    await db.query(`CREATE FUNCTION private.qa_production_fault() RETURNS trigger LANGUAGE plpgsql AS $q$
     BEGIN RAISE EXCEPTION 'QA_PRODUCTION_REVISION_WRITE_FAILED';END;$q$;
     CREATE TRIGGER qa_production_fault BEFORE UPDATE ON private.qa_fiscal_production_revision FOR EACH ROW EXECUTE FUNCTION private.qa_production_fault();`);
    expect((await produce(a,manufacturedA,2,ids.whA,ids.branchA)).error).toContain('QA_PRODUCTION_REVISION_WRITE_FAILED');
    expect(await state()).toEqual(before);expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);
   }finally{await db.query('ROLLBACK TO SAVEPOINT qa_prod_fault');await db.query('RELEASE SAVEPOINT qa_prod_fault');}
   const id=await succeed(a,manufacturedA,2,ids.whA,ids.branchA);
   expect(await prod(id)).toMatchObject({qty:2,cost:24,status:'completed'});expect(await unitEntries(id)).toHaveLength(3);
   expect((await state()).production.length).toBe(before.production.length+1);expect(await revision()).toBe(1);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_prod_fault_setup');await db.query('RELEASE SAVEPOINT qa_prod_fault_setup');}
  expect(await state()).toEqual(before);expect(await revision()).toBe(0);
 });
 it('actual manual production waits before delegated native stock writer, unrelated scope free and rollback releases all effects',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.production_manager,before=await state();
  const blocker=openDb(url!),observer=openDb(url!);await blocker.connect();await observer.connect();await db.query('SAVEPOINT qa_prod_wait');
  let writing:Promise<string>|null=null,waiting:Promise<{ok:boolean}>|null=null,released=false;
  try{
   const dbPid=(await q('SELECT pg_backend_pid() AS pid'))[0].pid,blockerPid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){for(let i=0;i<40;i++){if((await observer.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid])).rows[0].waiting)return true;await new Promise(resolve=>setTimeout(resolve,25));}return false;}
   await blocker.query('BEGIN');await blocker.query("SET LOCAL lock_timeout='5s'");await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   await db.query("SET LOCAL lock_timeout='5s'");writing=succeed(a,manufacturedA,2,ids.whA,ids.branchA);void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await blocker.query('ROLLBACK');const id=await writing;expect(await prod(id)).toMatchObject({qty:2,cost:24});expect(await revision()).toBe(1);
   await blocker.query('BEGIN');await blocker.query("SET LOCAL lock_timeout='5s'");waiting=blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(()=>({ok:false}));
   expect(await waitForLock(blockerPid)).toBe(true);await db.query('ROLLBACK TO SAVEPOINT qa_prod_wait');released=true;expect(await waiting).toEqual({ok:true});
   expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);expect(await state()).toEqual(before);
  }finally{
   if(writing&&!waiting){await blocker.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_prod_wait').catch(()=>{});
   if(waiting)await waiting;await blocker.query('ROLLBACK').catch(()=>{});await blocker.end();await observer.end();await db.query('RELEASE SAVEPOINT qa_prod_wait');
  }
 },30000);
});
