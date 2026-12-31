/**
 * QA only: actual legacy direct raw adjustment, prospective scope and accounting
 * evidence. Temporary definitions and all fixtures rollback on local CI.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-fiscal-raw-adjust:'+branch;
type Result={success?:boolean;error?:string;detail?:string;no_change?:boolean;quantity?:number;raw_material_id?:string};
describe.skipIf(!local)('QA actual direct raw stock adjustment fiscal scope',()=>{
 let db:pg.Client,ids:RlsIds,available=false;
 const rawA=randomUUID(),rawB=randomUUID();
 async function q(sql:string,args:unknown[]=[]){return (await db.query(sql,args)).rows;}
 async function adjust(actor:string,raw:string,branch:string,target:number,reason:string){
  const r=await runAsPersist(db,actor,'SELECT public.adjust_raw_stock($1,$2,$3,$4) AS r',[raw,branch,target,reason]);
  expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function revision(branch=ids.branchA){return Number((await q('SELECT revision FROM private.qa_fiscal_adjust_revision WHERE branch_id=$1',[branch]))[0].revision);}
 async function qty(raw=rawA,branch=ids.branchA){return Number((await q('SELECT quantity FROM public.raw_material_inventory WHERE raw_material_id=$1 AND branch_id=$2',[raw,branch]))[0].quantity);}
 async function batchQty(raw=rawA,branch=ids.branchA){return Number((await q('SELECT sum(quantity) AS qty FROM public.raw_material_batches WHERE raw_material_id=$1 AND branch_id=$2',[raw,branch]))[0].qty);}
 async function movements(raw=rawA,branch=ids.branchA){return q("SELECT quantity::float8 AS qty,unit_cost::float8 AS cost,total_cost::float8 AS amount,reference_number FROM public.inventory_ledger WHERE raw_material_id=$1 AND branch_id=$2 AND reference_type='adjustment' ORDER BY id",[raw,branch]);}
 async function journals(branch=ids.branchA){return q("SELECT id,description FROM public.journal_entries WHERE branch_id=$1 AND reference_type='adjustment' ORDER BY id",[branch]);}
 async function journalLines(branch:string,reason:string){return q(`SELECT m.semantic_key,l.debit::float8 AS debit,l.credit::float8 AS credit FROM public.journal_entries j
  JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id JOIN public.account_mappings m ON m.account_id=l.account_id AND m.branch_id=j.branch_id
  WHERE j.branch_id=$1 AND j.reference_type='adjustment' AND j.description=$2 AND m.semantic_key IN ('inventory_rm','stock_variance') ORDER BY m.semantic_key`,[branch,'تسوية خامات '+reason]);}
 async function history(){return q('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id IN ($1,$2) ORDER BY id',[ids.branchA,ids.branchB]);}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  for(const [raw,branch,wh,quantity,cost] of [[rawA,ids.branchA,ids.whA,10,4],[rawB,ids.branchB,ids.whB,6,2]] as const){
   await db.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[wh,branch]);
   await db.query("INSERT INTO public.raw_materials(id,code,name,branch_id,default_cost,is_active) VALUES($1,$2,'QA adjustment raw',$3,$4,true)",[raw,'QA-ADJ-'+raw,branch,cost]);
   await db.query('INSERT INTO public.raw_material_inventory(raw_material_id,branch_id,quantity,avg_cost) VALUES($1,$2,$3,$4)',[raw,branch,quantity,cost]);
   await db.query("INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type) VALUES($1,$2,$3,$4,$5,$6,'opening')",[raw,branch,wh,'QA-ADJ-'+raw,quantity,cost]);
   await db.query("INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,entry_type,reference_type) VALUES($1,$2,$3,$4,$5,$4::numeric*$5::numeric,'adjustment','opening')",[raw,branch,wh,quantity,cost]);
  }
  await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
    VALUES($1,CURRENT_DATE-7,'closed',now()-interval '7 days','{"sentinel":"QA original A"}'::jsonb),
    ($2,CURRENT_DATE-7,'closed',now()-interval '7 days','{"sentinel":"QA original B"}'::jsonb)`,[ids.branchA,ids.branchB]);
  await db.query(`
    CREATE TABLE private.qa_fiscal_adjust_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
    REVOKE ALL ON TABLE private.qa_fiscal_adjust_revision FROM PUBLIC,anon,authenticated,service_role;
    CREATE FUNCTION private.qa_fiscal_adjust_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('qa-fiscal-raw-adjust:'||p_branch::text,0));
      PERFORM 1 FROM private.qa_fiscal_adjust_revision WHERE branch_id=p_branch FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'QA_ADJUST_SCOPE_ABSENT';END IF;
    END;$q$;
    CREATE FUNCTION private.qa_fiscal_adjust_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
    BEGIN
      UPDATE private.qa_fiscal_adjust_revision SET revision=revision+1 WHERE branch_id=p_branch;
      IF NOT FOUND THEN RAISE EXCEPTION 'QA_ADJUST_SCOPE_ABSENT';END IF;
    END;$q$;
    REVOKE ALL ON FUNCTION private.qa_fiscal_adjust_lock(uuid),private.qa_fiscal_adjust_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_fiscal_adjust_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  const s=(await q("SELECT pg_get_functiondef('public.adjust_raw_stock(uuid,uuid,numeric,text)'::regprocedure) AS definition"))[0].definition as string;
  const read='SELECT COALESCE(quantity, 0), COALESCE(avg_cost, 0)\n    INTO v_cur, v_cost';
  const end="RETURN jsonb_build_object('success', true, 'raw_material_id', p_raw_material_id, 'quantity', p_new_quantity);";
  for(const marker of [read,end])expect(s.split(marker).length,marker).toBe(2);
  expect(s.indexOf(read)).toBeGreaterThan(s.indexOf("'BRANCH_MISMATCH'"));
  expect(s.indexOf(read)).toBeGreaterThan(s.indexOf("'NOT_ALLOWED'"));
  expect(s.indexOf(end)).toBeGreaterThan(s.indexOf('public._post_journal_entry'));
  // Preserve the canonical role/primary branch checks. QA fixture imposes
  // explicit active source scope as an additional assumption before lock,
  // not a claim that the installed legacy entrypoint establishes that contract.
  await db.query(s.replace(read,`IF auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch_id)
    OR NOT EXISTS(SELECT 1 FROM public.raw_materials WHERE id=p_raw_material_id AND branch_id=p_branch_id AND is_active) THEN
      RETURN jsonb_build_object('success',false,'error','QA_ADJUST_SCOPE_UNVERIFIED');
    END IF;
    PERFORM private.qa_fiscal_adjust_lock(p_branch_id);
    IF NOT EXISTS(SELECT 1 FROM public.raw_materials WHERE id=p_raw_material_id AND branch_id=p_branch_id AND is_active) THEN
      RAISE EXCEPTION 'QA_ADJUST_SCOPE_CHANGED';
    END IF;
    `+read).replace(end,'PERFORM private.qa_fiscal_adjust_touch(p_branch_id);\n    '+end));
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('actual reduction and increase use recorded quantity and matching debit/credit, no-op and independent branch',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.warehouse_manager,old=await history(),priorJournals=await journals();
  await db.query('SAVEPOINT qa_adj_effects');
  try{
   expect(await adjust(a,rawB,ids.branchB,5,'QA not my branch')).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
   expect(await adjust(ids.users.cashier,rawA,ids.branchA,7,'QA no role')).toMatchObject({success:false,error:'NOT_ALLOWED'});
   expect(await revision()).toBe(0);expect(await qty()).toBe(10);expect(await qty(rawB,ids.branchB)).toBe(6);
   expect(await adjust(a,rawA,ids.branchA,7,'QA decrease')).toMatchObject({success:true,quantity:7});
   expect(await qty()).toBe(7);expect(await batchQty()).toBe(7);expect(await revision()).toBe(1);
   expect(await movements()).toEqual([{qty:-3,cost:4,amount:-12,reference_number:'QA decrease'}]);
   expect(await journalLines(ids.branchA,'QA decrease')).toEqual([{semantic_key:'inventory_rm',debit:0,credit:12},{semantic_key:'stock_variance',debit:12,credit:0}]);
   expect(await adjust(a,rawA,ids.branchA,7,'QA retry')).toMatchObject({success:true,no_change:true});
   expect(await revision()).toBe(1);expect((await journals()).length).toBe(priorJournals.length+1);expect((await movements()).length).toBe(1);
   expect(await adjust(a,rawA,ids.branchA,9,'QA increase')).toMatchObject({success:true,quantity:9});
   expect(await qty()).toBe(9);expect(await batchQty()).toBe(9);expect(await revision()).toBe(2);
   expect(await movements()).toEqual([{qty:-3,cost:4,amount:-12,reference_number:'QA decrease'},{qty:2,cost:4,amount:8,reference_number:'QA increase'}]);
   expect(await journalLines(ids.branchA,'QA increase')).toEqual([{semantic_key:'inventory_rm',debit:8,credit:0},{semantic_key:'stock_variance',debit:0,credit:8}]);
   expect(await revision(ids.branchB)).toBe(0);expect(await qty(rawB,ids.branchB)).toBe(6);
   expect(await adjust(ids.users.super_admin,rawB,ids.branchB,5,'QA unrelated branch')).toMatchObject({success:true,quantity:5});
   expect(await revision(ids.branchB)).toBe(1);expect(await revision()).toBe(2);expect(await qty()).toBe(9);expect(await qty(rawB,ids.branchB)).toBe(5);
   expect(await journalLines(ids.branchB,'QA unrelated branch')).toEqual([{semantic_key:'inventory_rm',debit:0,credit:2},{semantic_key:'stock_variance',debit:2,credit:0}]);
   expect(await history()).toEqual(old);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_adj_effects');await db.query('RELEASE SAVEPOINT qa_adj_effects');}
  expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);expect(await qty()).toBe(10);expect(await batchQty()).toBe(10);
 });
 it('actual final revision-write exception restores positive or negative adjustment stock and journal',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.warehouse_manager,old=await history(),before=await journals(),ledger=await movements();
  await db.query('SAVEPOINT qa_adj_fault');
  try{
   await db.query(`CREATE FUNCTION private.qa_adjust_fault() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_ADJUST_REVISION_WRITE_FAILED';END;$q$;
    CREATE TRIGGER qa_adjust_fault BEFORE UPDATE ON private.qa_fiscal_adjust_revision FOR EACH ROW EXECUTE FUNCTION private.qa_adjust_fault();`);
   for(const target of [7,12]){
    expect(await adjust(a,rawA,ids.branchA,target,'QA fault')).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_ADJUST_REVISION_WRITE_FAILED'});
    expect(await qty()).toBe(10);expect(await batchQty()).toBe(10);expect(await journals()).toEqual(before);expect(await movements()).toEqual(ledger);
    expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);expect(await history()).toEqual(old);
   }
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_adj_fault');await db.query('RELEASE SAVEPOINT qa_adj_fault');}
 });
 it('actual direct adjustment waits before current-balance read; unrelated scope available; rollback releases native scope and restores balances',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.warehouse_manager,old=await history(),journal=await journals(),ledger=await movements();
  const blocker=openDb(url!),observer=openDb(url!);await blocker.connect();await observer.connect();await db.query('SAVEPOINT qa_adj_wait');
  let writing:Promise<Result>|null=null,waiting:Promise<{ok:boolean}>|null=null,released=false;
  try{
   const dbPid=(await q('SELECT pg_backend_pid() AS pid'))[0].pid,blockerPid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){for(let i=0;i<40;i++){if((await observer.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid])).rows[0].waiting)return true;await new Promise(resolve=>setTimeout(resolve,25));}return false;}
   await blocker.query('BEGIN');await blocker.query("SET LOCAL lock_timeout='5s'");
   await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   await db.query("SET LOCAL lock_timeout='5s'");writing=adjust(a,rawA,ids.branchA,8,'QA waited');void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await blocker.query('ROLLBACK');expect(await writing).toMatchObject({success:true,quantity:8});expect(await revision()).toBe(1);expect(await qty()).toBe(8);
   await blocker.query('BEGIN');await blocker.query("SET LOCAL lock_timeout='5s'");waiting=blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(()=>({ok:false}));
   expect(await waitForLock(blockerPid)).toBe(true);await db.query('ROLLBACK TO SAVEPOINT qa_adj_wait');released=true;expect(await waiting).toEqual({ok:true});
   expect(await revision()).toBe(0);expect(await qty()).toBe(10);expect(await batchQty()).toBe(10);expect(await journals()).toEqual(journal);expect(await movements()).toEqual(ledger);expect(await history()).toEqual(old);
  }finally{
   if(writing&&!waiting){await blocker.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_adj_wait').catch(()=>{});
   if(waiting)await waiting;await blocker.query('ROLLBACK').catch(()=>{});await blocker.end();await observer.end();await db.query('RELEASE SAVEPOINT qa_adj_wait');
  }
 },30000);
});
