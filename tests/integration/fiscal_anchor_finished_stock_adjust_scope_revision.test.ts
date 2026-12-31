/**
 * QA only: actual direct finished-product stock maintenance adjustment.
 * Temporary exact source overlay and all stock fixtures rollback on local CI.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-fiscal-fg-adjust:'+branch;
type Result={success?:boolean;error?:string;detail?:string;no_change?:boolean;inventory_id?:string};
describe.skipIf(!local)('QA actual finished-product adjustment maintenance scope',()=>{
 let db:pg.Client,ids:RlsIds,available=false,invA:string,invA2:string,invB:string,whA2:string;
 const productA=randomUUID(),productB=randomUUID();
 async function q(sql:string,args:unknown[]=[]){return (await db.query(sql,args)).rows;}
 async function adjust(actor:string,inventory:string,target:number,reason:string){
  const r=await runAsPersist(db,actor,'SELECT public.adjust_stock($1,$2,$3) AS r',[inventory,target,reason]);
  expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function revision(branch=ids.branchA){return Number((await q('SELECT revision FROM private.qa_fiscal_fg_adjust_revision WHERE branch_id=$1',[branch]))[0].revision);}
 async function qty(inv=invA){return Number((await q('SELECT quantity FROM public.inventory WHERE id=$1',[inv]))[0].quantity);}
 async function balances(){return [await qty(invA),await qty(invA2),await qty(invB)];}
 async function journalLines(branch:string,reason:string){return q(`SELECT m.semantic_key,l.debit::float8 AS debit,l.credit::float8 AS credit FROM public.journal_entries j
  JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id JOIN public.account_mappings m ON m.account_id=l.account_id AND m.branch_id=j.branch_id
  WHERE j.branch_id=$1 AND j.reference_type='adjustment' AND j.description=$2 AND m.semantic_key IN ('inventory_fg','stock_variance') ORDER BY m.semantic_key`,[branch,'تسوية مخزون '+reason]);}
 async function journalCount(branch:string,reason:string){return Number((await q("SELECT count(*) AS n FROM public.journal_entries WHERE branch_id=$1 AND reference_type='adjustment' AND description=$2",[branch,'تسوية مخزون '+reason]))[0].n);}
 async function movements(reason:string){return q("SELECT product_id,branch_id,warehouse_id,quantity::float8 AS qty,unit_cost::float8 AS cost,total_cost::float8 AS amount,before_qty::float8 AS before,after_qty::float8 AS after FROM public.inventory_ledger WHERE reference_type='adjustment' AND reference_number=$1 ORDER BY id",[reason]);}
 async function history(){return q('SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id IN ($1,$2) ORDER BY id',[ids.branchA,ids.branchB]);}
 async function state(){return {
  balances:await balances(),
  inv:await q('SELECT to_jsonb(i) AS v FROM public.inventory i WHERE id IN ($1,$2,$3) ORDER BY id',[invA,invA2,invB]),
  batches:await q('SELECT to_jsonb(b) AS v FROM public.inventory_batches b WHERE product_id IN ($1,$2) ORDER BY id',[productA,productB]),
  ledger:await q('SELECT to_jsonb(l) AS v FROM public.inventory_ledger l WHERE product_id IN ($1,$2) ORDER BY id',[productA,productB]),
  transactions:await q('SELECT to_jsonb(t) AS v FROM public.stock_transactions t WHERE product_id IN ($1,$2) ORDER BY id',[productA,productB]),
  journals:await q('SELECT to_jsonb(j) AS v FROM public.journal_entries j WHERE branch_id IN ($1,$2) ORDER BY id',[ids.branchA,ids.branchB]),
  lines:await q('SELECT to_jsonb(l) AS v FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.branch_id IN ($1,$2) ORDER BY l.id',[ids.branchA,ids.branchB]),
  history:await history()
 };}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  whA2=(await q("INSERT INTO public.warehouses(name,branch_id,is_active) VALUES('QA separate FG warehouse',$1,true) RETURNING id",[ids.branchA]))[0].id;
  await db.query(`INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES
   ($1,'QA adjustment product A',$3,7,15,true),($2,'QA adjustment product B',$4,2,5,true)`,[productA,productB,ids.branchA,ids.branchB]);
  for(const [product,wh,branch,quantity] of [[productA,ids.whA,ids.branchA,5],[productA,whA2,ids.branchA,6],[productB,ids.whB,ids.branchB,3]] as const){
   const id=(await q('INSERT INTO public.inventory(product_id,warehouse_id,branch_id,quantity) VALUES($1,$2,$3,$4) RETURNING id',[product,wh,branch,quantity]))[0].id;
   if(wh===ids.whA)invA=id;else if(wh===whA2)invA2=id;else invB=id;
  }
  for(const [product,wh,branch,number,quantity,cost,days] of [
   [productA,ids.whA,ids.branchA,'QA-FG-A1',1,3,1],[productA,ids.whA,ids.branchA,'QA-FG-A2',4,5,2],
   [productA,whA2,ids.branchA,'QA-FG-OTHER-WH',6,9,1],[productB,ids.whB,ids.branchB,'QA-FG-B',3,2,1]
  ] as const){
   await db.query("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,expiry_date,source_type) VALUES($1,$2,$3,$4,$5,$6,CURRENT_DATE+$7::int,'opening')",[product,wh,branch,number,quantity,cost,days]);
   await db.query("INSERT INTO public.inventory_ledger(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,total_cost,entry_type,reference_type) VALUES($1,$2,$3,$4,$5,$6,$5::numeric*$6::numeric,'adjustment','opening')",[product,wh,branch,number,quantity,cost]);
  }
  await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
    VALUES($1,CURRENT_DATE-7,'closed',now()-interval '7 days','{"sentinel":"QA FG A"}'::jsonb),
    ($2,CURRENT_DATE-7,'closed',now()-interval '7 days','{"sentinel":"QA FG B"}'::jsonb)`,[ids.branchA,ids.branchB]);
  await db.query(`
   CREATE TABLE private.qa_fiscal_fg_adjust_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0);
   REVOKE ALL ON TABLE private.qa_fiscal_fg_adjust_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_fiscal_fg_adjust_lock(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('qa-fiscal-fg-adjust:'||p_branch::text,0));
    PERFORM 1 FROM private.qa_fiscal_fg_adjust_revision WHERE branch_id=p_branch FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'QA_FG_ADJUST_SCOPE_ABSENT';END IF;
   END;$q$;
   CREATE FUNCTION private.qa_fiscal_fg_adjust_touch(p_branch uuid) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
    UPDATE private.qa_fiscal_fg_adjust_revision SET revision=revision+1 WHERE branch_id=p_branch;
    IF NOT FOUND THEN RAISE EXCEPTION 'QA_FG_ADJUST_SCOPE_ABSENT';END IF;
   END;$q$;
   REVOKE ALL ON FUNCTION private.qa_fiscal_fg_adjust_lock(uuid),private.qa_fiscal_fg_adjust_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_fiscal_fg_adjust_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  const s=(await q("SELECT pg_get_functiondef('public.adjust_stock(uuid,numeric,text)'::regprocedure) AS def"))[0].def as string;
  const decl='DECLARE\n  v_inv record;';
  const read='SELECT i.id, i.product_id, i.warehouse_id, i.quantity, i.branch_id, p.cost_price AS cost';
  const beforeDelta='v_delta := p_new_quantity - v_inv.quantity;';
  const finish="RETURN jsonb_build_object('success', true, 'inventory_id', p_inventory_id);";
  for(const marker of [decl,read,beforeDelta,finish])expect(s.split(marker).length,marker).toBe(2);
  expect(s.indexOf(read)).toBeGreaterThan(s.indexOf("'NOT_ALLOWED'"));
  expect(s.indexOf(beforeDelta)).toBeGreaterThan(s.indexOf("'BRANCH_MISMATCH'"));
  expect(s.indexOf(finish)).toBeGreaterThan(s.indexOf('public._post_journal_entry'));
  // Existing legacy role and locked branch checks are unchanged. QA explicitly
  // validates legitimate current source/warehouse before its scope lock; this
  // additional assumption is not a claim that the installed legacy path
  // already enforces the complete future fiscal-source authority contract.
  await db.query(s.replace(decl,decl+'\n  v_qa_branch uuid;\n  v_qa_product uuid;\n  v_qa_warehouse uuid;')
   .replace(read,`SELECT i.branch_id,i.product_id,i.warehouse_id INTO v_qa_branch,v_qa_product,v_qa_warehouse FROM public.inventory i WHERE i.id=p_inventory_id;
    IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','INVENTORY_NOT_FOUND');END IF;
    IF auth.uid() IS NULL OR NOT public.user_may_access_branch(v_qa_branch) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH');END IF;
    IF NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=v_qa_warehouse AND branch_id=v_qa_branch AND is_active)
     OR NOT EXISTS(SELECT 1 FROM public.products WHERE id=v_qa_product AND branch_id=v_qa_branch AND is_active)
     THEN RETURN jsonb_build_object('success',false,'error','QA_FG_ADJUST_SOURCE_UNVERIFIED');END IF;
    PERFORM private.qa_fiscal_fg_adjust_lock(v_qa_branch);
    `+read)
   .replace(beforeDelta,`IF v_qa_branch IS DISTINCT FROM v_inv.branch_id OR v_qa_product IS DISTINCT FROM v_inv.product_id OR v_qa_warehouse IS DISTINCT FROM v_inv.warehouse_id
    THEN RAISE EXCEPTION 'QA_FG_ADJUST_SCOPE_CHANGED';END IF;
    `+beforeDelta)
   .replace(finish,'PERFORM private.qa_fiscal_fg_adjust_touch(v_qa_branch);\n    '+finish));
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('actual selected warehouse decrease FIFO, increase catalog valuation, no-change and authorized independent branch',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.warehouse_manager,old=await history(),before=await state();
  await db.query('SAVEPOINT qa_fg_effects');
  try{
   expect(await adjust(a,invB,2,'QA foreign branch')).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
   expect(await adjust(ids.users.cashier,invA,3,'QA non warehouse role')).toMatchObject({success:false,error:'NOT_ALLOWED'});
   expect(await state()).toEqual(before);expect(await revision()).toBe(0);
   expect(await adjust(a,invA,3,'QA FG decrease')).toMatchObject({success:true,inventory_id:invA});expect(await revision()).toBe(1);expect(await balances()).toEqual([3,6,3]);
   expect(await movements('QA FG decrease')).toEqual([
    {product_id:productA,branch_id:ids.branchA,warehouse_id:ids.whA,qty:-1,cost:3,amount:-3,before:5,after:4},
    {product_id:productA,branch_id:ids.branchA,warehouse_id:ids.whA,qty:-1,cost:5,amount:-5,before:4,after:3}]);
   expect(await journalCount(ids.branchA,'QA FG decrease')).toBe(1);
   expect(await journalLines(ids.branchA,'QA FG decrease')).toEqual([{semantic_key:'inventory_fg',debit:0,credit:8},{semantic_key:'stock_variance',debit:8,credit:0}]);
   const after=await state();
   expect(await adjust(a,invA,3,'QA FG unchanged')).toMatchObject({success:true,no_change:true});expect(await revision()).toBe(1);expect(await state()).toEqual(after);
   expect(await adjust(a,invA,4,'QA FG increase')).toMatchObject({success:true,inventory_id:invA});expect(await revision()).toBe(2);expect(await balances()).toEqual([4,6,3]);
   expect(await movements('QA FG increase')).toEqual([{product_id:productA,branch_id:ids.branchA,warehouse_id:ids.whA,qty:1,cost:7,amount:7,before:3,after:4}]);
   expect(await journalCount(ids.branchA,'QA FG increase')).toBe(1);expect(await journalLines(ids.branchA,'QA FG increase')).toEqual([{semantic_key:'inventory_fg',debit:7,credit:0},{semantic_key:'stock_variance',debit:0,credit:7}]);
   expect(await revision(ids.branchB)).toBe(0);
   expect(await adjust(ids.users.super_admin,invB,2,'QA FG branch B')).toMatchObject({success:true,inventory_id:invB});
   expect(await balances()).toEqual([4,6,2]);expect(await revision()).toBe(2);expect(await revision(ids.branchB)).toBe(1);
   expect(await journalLines(ids.branchB,'QA FG branch B')).toEqual([{semantic_key:'inventory_fg',debit:0,credit:2},{semantic_key:'stock_variance',debit:2,credit:0}]);
   expect(await history()).toEqual(old);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_fg_effects');await db.query('RELEASE SAVEPOINT qa_fg_effects');}
  expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);expect(await state()).toEqual(before);
 });
 it('actual late revision-write fault rolls back both decrease and increase including FIFO and journal',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.warehouse_manager,before=await state();
  await db.query('SAVEPOINT qa_fg_fault');
  try{
   await db.query(`CREATE FUNCTION private.qa_fg_adjust_fault() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN RAISE EXCEPTION 'QA_FG_ADJUST_REVISION_WRITE_FAILED';END;$q$;
    CREATE TRIGGER qa_fg_adjust_fault BEFORE UPDATE ON private.qa_fiscal_fg_adjust_revision FOR EACH ROW EXECUTE FUNCTION private.qa_fg_adjust_fault();`);
   for(const target of [3,7]){
    expect(await adjust(a,invA,target,'QA FG fault')).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_FG_ADJUST_REVISION_WRITE_FAILED'});
    expect(await state()).toEqual(before);expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);
   }
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_fg_fault');await db.query('RELEASE SAVEPOINT qa_fg_fault');}
  expect(await state()).toEqual(before);
 });
 it('actual selected stock adjustment waits before native inventory lock, other branch available, rollback releases native scope and all effects',async ctx=>{
  if(!available)return ctx.skip();
  const a=ids.users.warehouse_manager,before=await state();
  const blocker=openDb(url!),observer=openDb(url!);await blocker.connect();await observer.connect();await db.query('SAVEPOINT qa_fg_wait');
  let writing:Promise<Result>|null=null,waiting:Promise<{ok:boolean}>|null=null,released=false;
  try{
   const dbPid=(await q('SELECT pg_backend_pid() AS pid'))[0].pid,blockerPid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   async function waitForLock(pid:number){for(let i=0;i<40;i++){if((await observer.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid])).rows[0].waiting)return true;await new Promise(resolve=>setTimeout(resolve,25));}return false;}
   await blocker.query('BEGIN');await blocker.query("SET LOCAL lock_timeout='5s'");await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]);
   await db.query("SET LOCAL lock_timeout='5s'");writing=adjust(a,invA,4,'QA FG waited');void writing.catch(()=>{});
   expect(await waitForLock(dbPid)).toBe(true);
   expect((await observer.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await blocker.query('ROLLBACK');expect(await writing).toMatchObject({success:true,inventory_id:invA});expect(await revision()).toBe(1);expect(await balances()).toEqual([4,6,3]);
   await blocker.query('BEGIN');await blocker.query("SET LOCAL lock_timeout='5s'");waiting=blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)]).then(()=>({ok:true})).catch(()=>({ok:false}));
   expect(await waitForLock(blockerPid)).toBe(true);await db.query('ROLLBACK TO SAVEPOINT qa_fg_wait');released=true;expect(await waiting).toEqual({ok:true});
   expect(await revision()).toBe(0);expect(await revision(ids.branchB)).toBe(0);expect(await state()).toEqual(before);
  }finally{
   if(writing&&!waiting){await blocker.query('ROLLBACK').catch(()=>{});await writing.catch(()=>{});}
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_fg_wait').catch(()=>{});
   if(waiting)await waiting;await blocker.query('ROLLBACK').catch(()=>{});await blocker.end();await observer.end();await db.query('RELEASE SAVEPOINT qa_fg_wait');
  }
 },30000);
});
