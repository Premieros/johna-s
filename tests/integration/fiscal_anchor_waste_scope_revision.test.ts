/**
 * QA-only actual waste request/approval lifecycle. Temporary definitions on
 * disposable local PostgreSQL inside BEGIN/ROLLBACK; never production schema.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-fiscal-waste:'+branch;
describe.skipIf(!local)('QA fiscal actual waste request and decision source scope',()=>{
 let db:pg.Client,ids:RlsIds,available=false,preexisting:string;
 const product=randomUUID(),productB=randomUUID(),unit=randomUUID(),category=randomUUID();
 async function q(sql:string,args:unknown[]=[]){return (await db.query(sql,args)).rows;}
 async function invoke(actor:string,sql:string,args:unknown[]){
  await db.query('SAVEPOINT qa_waste_rpc');
  try{
   const r=await runAsPersist(db,actor,sql,args);
   if(r.error){await db.query('ROLLBACK TO SAVEPOINT qa_waste_rpc');await db.query('RESET ROLE');await db.query('RESET app.user_id');}
   return r;
  }finally{await db.query('RELEASE SAVEPOINT qa_waste_rpc');}
 }
 async function create(actor:string,branch:string,wh:string,target:string,qty:number,isUnit=false){
  return invoke(actor,`SELECT public.create_waste_entry($1,$2,$3,$4,99,'QA actual waste',NULL,$5,$6,$7,NULL) AS id`,
   [branch,category,isUnit?'raw_material':'damaged',qty,isUnit?target:null,isUnit?null:target,wh]);
 }
 async function actualCreate(actor:string,branch:string,wh:string,target:string,qty:number,isUnit=false){
  const x=await create(actor,branch,wh,target,qty,isUnit);expect(x.error).toBeUndefined();return x.rows[0].id as string;
 }
 async function decide(actor:string,id:string,approve=true){
  return invoke(actor,'SELECT public.approve_waste($1,$2,$3)',[id,approve,approve?null:'QA reject']);
 }
 async function revision(branch=ids.branchA){return Number((await q('SELECT revision FROM private.qa_fiscal_waste_revision WHERE branch_id=$1',[branch]))[0].revision);}
 async function qty(target=product,branch=ids.branchA,wh=ids.whA){return Number((await q('SELECT quantity FROM public.inventory WHERE product_id=$1 AND branch_id=$2 AND warehouse_id=$3',[target,branch,wh]))[0].quantity);}
 async function history(){return q('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id IN ($1,$2) ORDER BY id',[ids.branchA,ids.branchB]);}
 async function journals(){return q('SELECT to_jsonb(j) AS journal FROM public.journal_entries j WHERE branch_id IN ($1,$2) ORDER BY id',[ids.branchA,ids.branchB]);}
 async function request(id:string){return (await q('SELECT status,approved_total_cost::float8 AS cost,approved_by FROM public.waste_entries WHERE id=$1',[id]))[0];}
 async function wasteLedger(id:string){return q(`SELECT quantity::float8 AS quantity,total_cost::float8 AS cost,before_qty::float8 AS before,after_qty::float8 AS after
  FROM public.inventory_ledger WHERE reference_type='waste' AND reference_id=$1 ORDER BY id`,[id]);}
 async function unitLedger(id:string){return q(`SELECT quantity::float8 AS quantity,unit_cost::float8 AS cost,batch_number
  FROM public.inventory_unit_entries WHERE reference_type='waste' AND reference_id=$1 ORDER BY unit_cost,id`,[id]);}
 async function unitQty(){return Number((await q('SELECT sum(quantity) AS qty FROM public.inventory_unit_batches WHERE unit_id=$1 AND branch_id=$2 AND warehouse_id=$3',[unit,ids.branchA,ids.whA]))[0].qty);}
 async function audit(id:string){return q(`SELECT action,branch_id,user_id FROM public.audit_log WHERE entity='waste_entry' AND entity_id=$1 ORDER BY action`,[id]);}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  // Explicit permissions only on synthetic rollback fixture. Existing native
  // actor role checks stay in the functions; no installed grants or bypass.
  await db.query(`UPDATE public.roles SET permissions=permissions||'["waste.create","waste.approve","waste.view"]'::jsonb
    WHERE role IN ('branch_manager','cashier')`);
  await db.query("INSERT INTO public.waste_categories(id,name,name_en,is_active) VALUES($1,'QA fiscal waste','QA fiscal waste',true)",[category]);
  await db.query(`INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES
    ($1,'QA FIFO waste A',$3,99,120,true),($2,'QA FIFO waste B',$4,2,5,true)`,[product,productB,ids.branchA,ids.branchB]);
  await db.query(`INSERT INTO public.inventory(product_id,warehouse_id,branch_id,quantity) VALUES($1,$3,$5,4),($2,$4,$6,2)`,[product,productB,ids.whA,ids.whB,ids.branchA,ids.branchB]);
  await db.query(`INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,quantity,unit_cost,expiry_date) VALUES
   ($1,$3,$5,1,10,CURRENT_DATE+1),($1,$3,$5,3,10.01,CURRENT_DATE+2),($2,$4,$6,2,2,CURRENT_DATE+1)`,
    [product,productB,ids.whA,ids.whB,ids.branchA,ids.branchB]);
  await db.query(`INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active)
    VALUES($1,$2,'QA inventory-unit waste','ready',$3,99,0,true)`,[unit,'QA-WASTE-'+unit,ids.branchA]);
  await db.query(`INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,expiry_date)
   VALUES($1,$2,$3,'QA-WASTE-U1',1,4,CURRENT_DATE+1),($1,$2,$3,'QA-WASTE-U2',2,5.01,CURRENT_DATE+2)`,[unit,ids.branchA,ids.whA]);
  await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
    VALUES($1,CURRENT_DATE-7,'closed',now()-interval '7 day','{"sentinel":"QA original A"}'::jsonb),
    ($2,CURRENT_DATE-7,'closed',now()-interval '7 day','{"sentinel":"QA original B"}'::jsonb)`,[ids.branchA,ids.branchB]);
  // A real native pending request existing before the prospective guard is
  // installed, used for the independent approval serialization test.
  preexisting=await actualCreate(ids.users.branch_manager,ids.branchA,ids.whA,product,1);
  await db.query(`
   CREATE TABLE private.qa_fiscal_waste_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_fiscal_waste_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_fiscal_waste_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('qa-fiscal-waste:'||p_branch::text,0));
    PERFORM 1 FROM private.qa_fiscal_waste_revision WHERE branch_id=p_branch FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'QA_WASTE_SCOPE_ABSENT'; END IF;
   END;$q$;
   CREATE FUNCTION private.qa_fiscal_waste_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
    UPDATE private.qa_fiscal_waste_revision SET revision=revision+1 WHERE branch_id=p_branch;
    IF NOT FOUND THEN RAISE EXCEPTION 'QA_WASTE_SCOPE_ABSENT'; END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_fiscal_waste_lock(uuid),private.qa_fiscal_waste_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_fiscal_waste_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  const createDef=(await q("SELECT pg_get_functiondef('public.create_waste_entry(uuid,uuid,text,numeric,numeric,text,uuid,uuid,uuid,uuid,uuid)'::regprocedure) AS definition"))[0].definition as string;
  const write='INSERT INTO public.waste_entries(';
  const finish='RETURN v_id;';
  for(const m of [write,finish])expect(createDef.split(m).length,m).toBe(2);
  expect(createDef.indexOf(write)).toBeGreaterThan(createDef.indexOf("'WASTE_TARGET_BRANCH_MISMATCH'"));
  expect(createDef.indexOf(write)).toBeGreaterThan(createDef.indexOf("public.can_permission('waste.create')"));
  await db.query(createDef.replace(write,'PERFORM private.qa_fiscal_waste_lock(p_branch_id);\n  '+write)
   .replace(finish,'PERFORM private.qa_fiscal_waste_touch(p_branch_id);\n  '+finish));
  const decision=(await q("SELECT pg_get_functiondef('public.approve_waste(uuid,boolean,text)'::regprocedure) AS definition"))[0].definition as string;
  const decl='DECLARE\n  v_entry public.waste_entries%ROWTYPE;';
  const read='SELECT *\n  INTO v_entry\n  FROM public.waste_entries\n  WHERE id = p_waste_id\n  FOR UPDATE;';
  const nativeAuth="IF NOT public.user_may_access_branch(v_entry.branch_id) THEN RAISE EXCEPTION 'BRANCH_ACCESS_DENIED'; END IF;";
  const rejectFinish='RETURN;\n  END IF;';
  const approveFinish='v_entry.branch_id\n  );\nEND;';
  for(const m of [decl,read,nativeAuth,rejectFinish,approveFinish])expect(decision.split(m).length,m).toBe(2);
  expect(decision.indexOf(read)).toBeGreaterThan(decision.indexOf("public.can_permission('waste.approve')"));
  await db.query(decision.replace(decl,decl+'\n  v_qa_scope uuid;')
   .replace(read,`SELECT branch_id INTO v_qa_scope FROM public.waste_entries WHERE id=p_waste_id;
    IF v_qa_scope IS NULL THEN RAISE EXCEPTION 'WASTE_NOT_FOUND'; END IF;
    IF NOT public.user_may_access_branch(v_qa_scope) THEN RAISE EXCEPTION 'BRANCH_ACCESS_DENIED'; END IF;
    PERFORM private.qa_fiscal_waste_lock(v_qa_scope);
    `+read)
   .replace(nativeAuth,nativeAuth+"\n  IF v_entry.branch_id IS DISTINCT FROM v_qa_scope THEN RAISE EXCEPTION 'QA_WASTE_SCOPE_CHANGED'; END IF;")
   .replace(rejectFinish,'PERFORM private.qa_fiscal_waste_touch(v_entry.branch_id);\n    '+rejectFinish)
   .replace(approveFinish,'v_entry.branch_id\n  );\n  PERFORM private.qa_fiscal_waste_touch(v_entry.branch_id);\nEND;'));
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('actual pending, FIFO approval, terminal retry, rejection and independent branch evidence',async ctx=>{
  if(!available)return ctx.skip();
  const old=await history(),j=await journals();
  await db.query('SAVEPOINT qa_waste_lifecycle');
  try{
   const a=ids.users.branch_manager,b=ids.users.cashier_b;
   const id=await actualCreate(a,ids.branchA,ids.whA,product,3);
   expect(await request(id)).toMatchObject({status:'pending',approved_by:null});expect(await revision()).toBe(1);expect(await qty()).toBe(4);
   expect((await decide(b,id)).error).toContain('BRANCH_ACCESS_DENIED');
   expect(await revision(ids.branchB)).toBe(0);expect(await revision()).toBe(1);
   expect((await decide(a,id)).error).toBeUndefined();expect(await revision()).toBe(2);
   expect(await request(id)).toMatchObject({status:'approved',cost:30.02,approved_by:a});expect(await qty()).toBe(1);
   const layers=await q('SELECT quantity::float8 AS qty FROM public.inventory_batches WHERE product_id=$1 ORDER BY expiry_date,id',[product]);
   expect(layers).toEqual([{qty:0},{qty:1}]);
   expect(await wasteLedger(id)).toEqual([{quantity:-3,cost:-30.02,before:4,after:1}]);
   expect(await audit(id)).toEqual([{action:'approve',branch_id:ids.branchA,user_id:a},{action:'create',branch_id:ids.branchA,user_id:a}]);
   expect((await decide(a,id)).error).toContain('WASTE_NOT_PENDING');expect(await revision()).toBe(2);
   const rejected=await actualCreate(a,ids.branchA,ids.whA,product,1);
   expect(await revision()).toBe(3);expect((await decide(a,rejected,false)).error).toBeUndefined();
   expect(await request(rejected)).toMatchObject({status:'rejected',approved_by:a});
   expect(await revision()).toBe(4);expect(await qty()).toBe(1);expect(await wasteLedger(rejected)).toEqual([]);
   expect(await audit(rejected)).toEqual([{action:'create',branch_id:ids.branchA,user_id:a},{action:'reject',branch_id:ids.branchA,user_id:a}]);
   const other=await actualCreate(b,ids.branchB,ids.whB,productB,1);
   expect((await decide(b,other)).error).toBeUndefined();expect(await revision(ids.branchB)).toBe(2);expect(await revision()).toBe(4);
   expect(await qty(productB,ids.branchB,ids.whB)).toBe(1);expect(await wasteLedger(other)).toEqual([{quantity:-1,cost:-2,before:2,after:1}]);
   expect(await history()).toEqual(old);expect(await journals()).toEqual(j);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_waste_lifecycle');await db.query('RELEASE SAVEPOINT qa_waste_lifecycle');}
  expect(await revision()).toBe(0);expect(await qty()).toBe(4);expect(await qty(productB,ids.branchB,ids.whB)).toBe(2);
 });
 it('actual inventory-unit FIFO approval and request/decision rollback when final revision cannot persist',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.branch_manager,j=await journals(),old=await history();
  await db.query('SAVEPOINT qa_unit_waste');
  try{
   const id=await actualCreate(a,ids.branchA,ids.whA,unit,2,true);expect(await revision()).toBe(1);
   const before=await request(id),auditBefore=await audit(id),requestsBefore=await q('SELECT id FROM public.waste_entries WHERE branch_id=$1 ORDER BY id',[ids.branchA]);
   await db.query('SAVEPOINT qa_waste_fault');
   try{
    await db.query(`CREATE FUNCTION private.qa_waste_revision_fault() RETURNS trigger LANGUAGE plpgsql AS $q$
      BEGIN RAISE EXCEPTION 'QA_WASTE_REVISION_WRITE_FAILED'; END;$q$;
      CREATE TRIGGER qa_waste_revision_fault BEFORE UPDATE ON private.qa_fiscal_waste_revision FOR EACH ROW EXECUTE FUNCTION private.qa_waste_revision_fault();`);
    expect((await create(a,ids.branchA,ids.whA,unit,1,true)).error).toContain('QA_WASTE_REVISION_WRITE_FAILED');
    expect(await q('SELECT id FROM public.waste_entries WHERE branch_id=$1 ORDER BY id',[ids.branchA])).toEqual(requestsBefore);
    expect((await decide(a,id)).error).toContain('QA_WASTE_REVISION_WRITE_FAILED');
    expect(await request(id)).toEqual(before);expect(await audit(id)).toEqual(auditBefore);expect(await unitLedger(id)).toEqual([]);expect(await unitQty()).toBe(3);
    expect(await revision()).toBe(1);expect(await revision(ids.branchB)).toBe(0);
   }finally{await db.query('ROLLBACK TO SAVEPOINT qa_waste_fault');await db.query('RELEASE SAVEPOINT qa_waste_fault');}
   expect((await decide(a,id)).error).toBeUndefined();expect(await request(id)).toMatchObject({status:'approved',cost:9.01,approved_by:a});
   expect(await unitLedger(id)).toEqual([{quantity:-1,cost:4,batch_number:'QA-WASTE-U1'},{quantity:-1,cost:5.01,batch_number:'QA-WASTE-U2'}]);
   expect(await unitQty()).toBe(1);expect(await revision()).toBe(2);expect(await journals()).toEqual(j);expect(await history()).toEqual(old);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_unit_waste');await db.query('RELEASE SAVEPOINT qa_unit_waste');}
  expect(await revision()).toBe(0);expect(await unitQty()).toBe(3);
 });
 it('actual pre-existing pending approval waits on scope before its write; rollback releases scope and leaves history',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.branch_manager,old=await history(),before=await request(preexisting),auditBefore=await audit(preexisting);
  const blocker=openDb(url!),observer=openDb(url!);await blocker.connect();await observer.connect();
  await db.query('SAVEPOINT qa_waste_wait');
  let writing:ReturnType<typeof decide>|null=null,waiting:Promise<{ok:boolean}>|null=null,released=false;
  try{
   const dbPid=(await q('SELECT pg_backend_pid() AS pid'))[0].pid;
   const blockerPid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){
    for(let i=0;i<40;i++){
     if((await observer.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid])).rows[0].waiting)return true;
     await new Promise(resolve=>setTimeout(resolve,25));
    }
    return false;
   }
   await blocker.query('BEGIN');await blocker.query("SET LOCAL lock_timeout='5s'");
   await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   await db.query("SET LOCAL lock_timeout='5s'");writing=decide(a,preexisting);void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await blocker.query('ROLLBACK');expect((await writing).error).toBeUndefined();expect(await revision()).toBe(1);
   expect(await request(preexisting)).toMatchObject({status:'approved',cost:10,approved_by:a});expect(await qty()).toBe(3);
   await blocker.query('BEGIN');await blocker.query("SET LOCAL lock_timeout='5s'");
   waiting=blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(()=>({ok:false}));
   expect(await waitForLock(blockerPid)).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_waste_wait');released=true;expect(await waiting).toEqual({ok:true});
   expect(await revision()).toBe(0);expect(await request(preexisting)).toEqual(before);expect(await audit(preexisting)).toEqual(auditBefore);
   expect(await wasteLedger(preexisting)).toEqual([]);expect(await qty()).toBe(4);expect(await history()).toEqual(old);
  }finally{
   if(writing&&!waiting){await blocker.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_waste_wait').catch(()=>{});
   if(waiting)await waiting;
   await blocker.query('ROLLBACK').catch(()=>{});await blocker.end();await observer.end();
   await db.query('RELEASE SAVEPOINT qa_waste_wait');
  }
 },30000);
});
