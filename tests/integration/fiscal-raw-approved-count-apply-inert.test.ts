import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {installApprovedRawWriterFixture,activateApprovedRawFixture} from './approvedRawWriterFixture';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success?:boolean;error?:string;detail?:string;stock_count_id?:string;items_applied?:number};
describe.skipIf(!local)('actual prospective approved raw count latest recorded price both directions',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',day='',oldDay='',oldClose='',oldDigest='';
 const rawPlus=randomUUID(),rawMinus=randomUUID(),rawMissing=randomUUID(),unit=randomUUID();
 async function q(sql:string,args:unknown[]=[]){return (await db.query(sql,args)).rows;}
 async function call(sql:string,args:unknown[],actor=ids.users.branch_manager){
  await db.query('SAVEPOINT fiscal_raw_count_rpc');try{
   const r=await runAsPersist(db,actor,sql,args);
   if(r.error){await db.query('ROLLBACK TO SAVEPOINT fiscal_raw_count_rpc');await db.query('RESET ROLE');await db.query('RESET app.user_id');}
   expect(r.error).toBeUndefined();return r.rows[0].r as Result;
  }finally{await db.query('RELEASE SAVEPOINT fiscal_raw_count_rpc');}
 }
 async function count(raw:string,qty:number){
  const r=await call("SELECT public.create_stock_count($1,$2,'cycle','QA approved price', $3::jsonb) r",[ids.branchA,ids.whA,JSON.stringify([{raw_material_id:raw,counted_quantity:qty,reason:'QA physical count'}])]);
  expect(r).toMatchObject({success:true});const id=r.stock_count_id!;
  expect(await call('SELECT public.submit_stock_count($1) r',[id])).toMatchObject({success:true});
  expect(await call('SELECT public.approve_stock_count($1) r',[id])).toMatchObject({success:true});
  return id;
 }
 async function revision(){return Number((await q('SELECT evidence_revision FROM private.fiscal_period_registry WHERE branch_id=$1',[ids.branchA]))[0].evidence_revision);}
 async function qty(raw:string){return Number((await q('SELECT quantity FROM public.raw_material_warehouse_inventory WHERE raw_material_id=$1 AND branch_id=$2 AND warehouse_id=$3',[raw,ids.branchA,ids.whA]))[0].quantity);}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');await db.query("SET LOCAL TIME ZONE 'Africa/Cairo'");
  await installApprovedRawWriterFixture(db,url);ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA]))[0].organization_id;
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='branch_manager'",[JSON.stringify(['inventory.count.create','inventory.count.submit','inventory.count.approve','inventory.count.apply','inventory.count.reject'])]);
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='owner'",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','inventory.view','inventory.ledger.view','warehouses.view','raw_materials.view'])]);
  await q("INSERT INTO public.units(id,code,name,symbol,is_active) VALUES($1,$2,'QA raw count unit','qa',true)",[unit,'QA-COUNT-'+unit]);
  for(const raw of [rawPlus,rawMinus,rawMissing]){
   await q("INSERT INTO public.raw_materials(id,code,name,branch_id,unit_id,default_cost,is_active) VALUES($1,$2,'QA raw count',$3,$4,$5,true)",[raw,'QA-RC-'+raw,ids.branchA,unit,raw===rawMissing?0:5]);
   await q("INSERT INTO public.raw_material_inventory(raw_material_id,branch_id,quantity,avg_cost) VALUES($1,$2,5,5)",[raw,ids.branchA]);
   await q("INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type,created_at) VALUES($1,$2,$3,$4,5,5,'opening','2020-01-01')",[raw,ids.branchA,ids.whA,'QA-LOT-'+raw]);
   await q("INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,created_at) VALUES($1,$2,$3,5,5,25,0,5,'adjustment','opening','2020-01-01')",[raw,ids.branchA,ids.whA]);
   await activateApprovedRawFixture(db,ids.branchA,ids.whA,raw);
   if(raw!==rawMissing)await q("INSERT INTO public.raw_material_price_events(raw_material_id,branch_id,unit_cost,reference_number,priced_at) VALUES($1,$2,7,$3,statement_timestamp())",[raw,ids.branchA,'QA-APPROVED-'+raw]);
  }
  await q("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time','00:00','00:00') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[ids.branchA]);
  day=(await q('SELECT private.current_fixed_business_date($1,now())::text d',[ids.branchA]))[0].d;
  oldDay=(await q('SELECT ($1::date-1)::text d',[day]))[0].d;
  await q("INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,$2::date::timestamp AT TIME ZONE 'Africa/Cairo') ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at",[ids.branchA,day]);
  await q("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0)",[ids.branchA,org,oldDay]);
  oldClose=(await q("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,$2,'closed',private.business_day_fixed_cutoff($1,$2),private.business_day_fixed_cutoff($1,$2),jsonb_build_object('success',true,'business_day_mode','fixed_time','window_start',$2::date::timestamp AT TIME ZONE 'Africa/Cairo','window_end',private.business_day_fixed_cutoff($1,$2))) RETURNING id",[ids.branchA,oldDay]))[0].id;
  oldDigest=(await q('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d;
  const capture=randomUUID(),receipt=randomUUID(),boundary={[ids.branchA]:{daily_close_id:oldClose,digest:oldDigest,window_end:(await q('SELECT private.business_day_fixed_cutoff($1,$2) d',[ids.branchA,oldDay]))[0].d,confirmed_new_start:day}};
  await q("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[capture,org,randomUUID(),ids.users.owner,oldDay,{[ids.branchA]:0},boundary]);
  await q("INSERT INTO private.fiscal_prospective_receipt(id,organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}','{}')",[receipt,org,capture,randomUUID(),ids.users.owner,oldDay,{[ids.branchA]:0},boundary]);
 });
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('applies real positive and negative raw counts at recorded price seven, not FIFO cost five',async ctx=>{
  if(!available)return ctx.skip();
  expect((await q('SELECT private.fiscal_raw_count_price_sources_current() ok'))[0].ok).toBe(true);
  expect((await q('SELECT private.fiscal_raw_count_apply_ready($1) ok',[org]))[0].ok).toBe(false);
  for(const raw of [rawPlus,rawMinus])expect((await q('SELECT unit_cost::float8 cost,price_source source,reference_number ref FROM private.stock_count_raw_price($1,ARRAY[$2]::uuid[],statement_timestamp())',[ids.branchA,raw]))[0]).toEqual({cost:7,source:'pricing',ref:'QA-APPROVED-'+raw});
  const plus=await count(rawPlus,7);
  expect((await call('SELECT public.apply_stock_count($1) r',[plus])).success).toBe(false);expect(await qty(rawPlus)).toBe(5);expect(await revision()).toBe(0);
  await q("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$");
  await q("CREATE OR REPLACE FUNCTION private.fiscal_raw_count_apply_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$");
  for(const [raw,target,id] of [[rawPlus,7,plus],[rawMinus,3,await count(rawMinus,3)]] as const){
   const result=await call('SELECT public.apply_stock_count($1) r',[id]);
   expect(result,JSON.stringify(result)).toMatchObject({success:true,items_applied:1});expect(await qty(raw)).toBe(target);
   const source=(await q("SELECT approved_unit_cost::float8 cost,approved_price_source source,approved_price_ref ref,effective_date::text work_date,before_quantity::float8 before_qty,counted_quantity::float8 counted,ledger_id,journal_id FROM private.fiscal_raw_count_apply_source WHERE stock_count_id=$1",[id]))[0];
   expect(source).toMatchObject({cost:7,source:'pricing',ref:'QA-APPROVED-'+raw,work_date:day,before_qty:5,counted:target});
   const ledger=(await q("SELECT quantity::float8 q,unit_cost::float8 cost,total_cost::float8 value,approved_cost_basis basis,approved_price_source source FROM public.inventory_ledger WHERE id=$1",[source.ledger_id]))[0];
   expect(ledger).toEqual({q:target-5,cost:7,value:(target-5)*7,basis:'approved_last_known',source:'pricing'});
   expect((await q("SELECT unit_cost::float8 cost FROM public.raw_material_batches WHERE batch_number=$1",['QA-LOT-'+raw]))[0].cost).toBe(5);
   expect((await call('SELECT public.apply_stock_count($1) r',[id])).success).toBe(false);
   const report=await call("SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'inventory',NULL,'raw_material',$3,$4) r",[ids.branchA,day,raw,ids.whA],ids.users.owner);
   expect(report,JSON.stringify(report)).toMatchObject({success:true,period_side:'new',known_old_quantity:null,known_new_quantity:null,full_quantity:null,full_value:null,recorded_raw_count_movement:{success:true,recorded_count_available:true,recorded_count_documents:1,recorded_quantity_delta:target-5,recorded_approved_movement_value:(target-5)*7,approved_price_basis:true,opening_assessed:false,full_balance:false}});
   await db.query('SAVEPOINT raw_count_report_unbound');try{
    await q("INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,entry_type,reference_type,reference_id,created_at) VALUES($1,$2,$3,1,7,7,'adjustment','stock_count',$4,now())",[raw,ids.branchA,ids.whA,randomUUID()]);
    const blocked=await call("SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'inventory',NULL,'raw_material',$3,$4) r",[ids.branchA,day,raw,ids.whA],ids.users.owner);
    expect(blocked).toMatchObject({success:true,recorded_raw_count_movement:{success:false,error:'FISCAL_RAW_COUNT_REPORT_UNBOUND_MOVEMENT'},full_quantity:null,full_value:null});
   }finally{await db.query('ROLLBACK TO SAVEPOINT raw_count_report_unbound');await db.query('RELEASE SAVEPOINT raw_count_report_unbound');}

  }
  expect(await revision()).toBe(2);
  const missing=await count(rawMissing,7),before=await qty(rawMissing);
  const denied=await call('SELECT public.apply_stock_count($1) r',[missing]);expect(JSON.stringify(denied)).toContain('FISCAL_RAW_COUNT_APPROVED_PRICE_UNAVAILABLE');
  expect(await qty(rawMissing)).toBe(before);expect(await revision()).toBe(2);
  expect((await q('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d).toBe(oldDigest);
  expect((await q("SELECT count(*)::int n FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=$1",[missing]))[0].n).toBe(0);
 });
});
