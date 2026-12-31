/**
 * QA only: actual legacy direct raw adjustment incompatibility, unmodified
 * canonical functions and disposable synthetic fixtures. No warehouse fallback.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success?:boolean;error?:string;detail?:string;no_change?:boolean;quantity?:number;raw_material_id?:string};
describe.skipIf(!local)('QA actual legacy direct raw adjustment refusal',()=>{
 let db:pg.Client,ids:RlsIds,available=false;
 const rawA=randomUUID(),rawB=randomUUID();
 async function q(sql:string,args:unknown[]=[]){return (await db.query(sql,args)).rows;}
 async function adjust(actor:string,raw:string,branch:string,target:number,reason:string){
  const r=await runAsPersist(db,actor,'SELECT public.adjust_raw_stock($1,$2,$3,$4) AS r',[raw,branch,target,reason]);
  expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function qty(raw=rawA,branch=ids.branchA){return Number((await q('SELECT quantity FROM public.raw_material_inventory WHERE raw_material_id=$1 AND branch_id=$2',[raw,branch]))[0].quantity);}
 async function batchQty(raw=rawA,branch=ids.branchA){return Number((await q('SELECT sum(quantity) AS qty FROM public.raw_material_batches WHERE raw_material_id=$1 AND branch_id=$2',[raw,branch]))[0].qty);}
 async function movements(raw=rawA,branch=ids.branchA){return q("SELECT quantity::float8 AS qty,unit_cost::float8 AS cost,total_cost::float8 AS amount,reference_number FROM public.inventory_ledger WHERE raw_material_id=$1 AND branch_id=$2 AND reference_type='adjustment' ORDER BY id",[raw,branch]);}
 async function journals(branch=ids.branchA){return q("SELECT id,description FROM public.journal_entries WHERE branch_id=$1 AND reference_type='adjustment' ORDER BY id",[branch]);}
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

  // The public four-argument function and both old helper overloads are
  // intentionally UNMODIFIED. This is a baseline functional regression guard,
  // not a tested positive writer or a synthetic fiscal revision protocol.
  const legacy=(await q("SELECT pg_get_functiondef('public.adjust_raw_stock(uuid,uuid,numeric,text)'::regprocedure) AS body"))[0].body as string;
  expect(legacy).toContain('public._raw_add(p_raw_material_id, p_branch_id, v_delta');
  expect(legacy).toContain('public._raw_remove_fifo(p_raw_material_id, p_branch_id, -v_delta');
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function state(){return {
  qty:[await qty(),await qty(rawB,ids.branchB)],
  batches:[await batchQty(),await batchQty(rawB,ids.branchB)],
  rawA:await movements(),rawB:await movements(rawB,ids.branchB),
  journalsA:await journals(),journalsB:await journals(ids.branchB),history:await history()
 };}
 it('canonical legacy reduction refuses missing authoritative warehouse; neither raw nor journal changes',async ctx=>{
  if(!available)return ctx.skip();
  const before=await state();
  expect(before.qty).toEqual([10,6]);expect(before.batches).toEqual([10,6]);
  expect(await adjust(ids.users.warehouse_manager,rawA,ids.branchA,7,'QA legacy reduction')).toMatchObject({success:false,error:'WAREHOUSE_REQUIRED'});
  expect(await state()).toEqual(before);
 });
 it('canonical legacy increase refuses missing warehouse source and repeat leaves both branches untouched',async ctx=>{
  if(!available)return ctx.skip();
  const before=await state();
  for(const reason of ['QA legacy increase','QA legacy increase retry']){
   expect(await adjust(ids.users.warehouse_manager,rawA,ids.branchA,12,reason)).toMatchObject({success:false,error:'WAREHOUSE_REQUIRED'});
   expect(await state()).toEqual(before);
  }
 });
 it('ordinary same quantity is no-op; role and assigned branch denial do not post anything',async ctx=>{
  if(!available)return ctx.skip();
  const before=await state();
  expect(await adjust(ids.users.warehouse_manager,rawA,ids.branchA,10,'QA legacy unchanged')).toMatchObject({success:true,no_change:true});
  expect(await adjust(ids.users.warehouse_manager,rawB,ids.branchB,5,'QA other branch')).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
  expect(await adjust(ids.users.cashier,rawA,ids.branchA,7,'QA non adjustment role')).toMatchObject({success:false,error:'NOT_ALLOWED'});
  expect(await state()).toEqual(before);
 });
});
