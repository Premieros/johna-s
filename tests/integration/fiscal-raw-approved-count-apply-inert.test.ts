import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {installApprovedRawWriterFixture,activateApprovedRawFixture} from './approvedRawWriterFixture';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success?:boolean;error?:string;detail?:string;stock_count_id?:string;items_applied?:number;replay?:boolean;ready?:boolean};
for(const alternateCutoff of [false,true])describe.skipIf(!local)('actual prospective approved raw count latest recorded price both directions '+(alternateCutoff?'branch-specific cutoff':'midnight cutoff'),()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',day='',oldDay='',oldClose='',oldDigest='';
 const oldApproval=randomUUID();
 const rawPlus=randomUUID(),rawMinus=randomUUID(),rawMissing=randomUUID(),unit=randomUUID(),rawMultiPlus=randomUUID(),rawMultiMinus=randomUUID(),rawMultiKnown=randomUUID(),rawZeroA=randomUUID(),rawZeroB=randomUUID(),rawDirectPlus=randomUUID(),rawDirectMinus=randomUUID(),rawDirectMissing=randomUUID(),rawDirectRollback=randomUUID(),extraWarehouse=randomUUID();
 async function q(sql:string,args:unknown[]=[]){return (await db.query(sql,args)).rows;}
 async function call(sql:string,args:unknown[],actor=ids.users.branch_manager){
  await db.query('SAVEPOINT fiscal_raw_count_rpc');try{
   const r=await runAsPersist(db,actor,sql,args);
   if(r.error){await db.query('ROLLBACK TO SAVEPOINT fiscal_raw_count_rpc');await db.query('RESET ROLE');await db.query('RESET app.user_id');}
   expect(r.error).toBeUndefined();return r.rows[0].r as Result;
  }finally{await db.query('RELEASE SAVEPOINT fiscal_raw_count_rpc');}
 }
 async function count(raw:string,qty:number){
  const items=JSON.stringify([{raw_material_id:raw,counted_quantity:qty,reason:'QA physical count'}]);
  const op=randomUUID();
  const callCreate=()=>call("SELECT public.process_fiscal_count_document_action($1,'create',$2,$3,$4,NULL,'cycle','QA approved price',$5::jsonb,NULL) r",[op,day,ids.branchA,ids.whA,items]);
  const r=await callCreate();
  expect(r,JSON.stringify(r)).toMatchObject({success:true,replay:false});const id=r.stock_count_id!;
  expect(await callCreate()).toMatchObject({success:true,replay:true,stock_count_id:id});
  for(const action of ['submit','approve']){
   const intent=randomUUID(),step=()=>call("SELECT public.process_fiscal_count_document_action($1,$2,$3,NULL,NULL,$4,NULL,NULL,NULL,NULL) r",[intent,action,day,id]);
   const result=await step();expect(result,JSON.stringify(result)).toMatchObject({success:true,replay:false});
   expect(await step()).toMatchObject({success:true,replay:true});
  }
  return id;
 }
 async function revision(){return Number((await q('SELECT evidence_revision FROM private.fiscal_period_registry WHERE branch_id=$1',[ids.branchA]))[0].evidence_revision);}
 async function qty(raw:string){return Number((await q('SELECT quantity FROM public.raw_material_warehouse_inventory WHERE raw_material_id=$1 AND branch_id=$2 AND warehouse_id=$3',[raw,ids.branchA,ids.whA]))[0].quantity);}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');await db.query("SET LOCAL TIME ZONE 'Africa/Cairo'");
  await installApprovedRawWriterFixture(db,url);ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA]))[0].organization_id;
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='branch_manager'",[JSON.stringify(['inventory.count.create','inventory.count.submit','inventory.count.approve','inventory.count.apply','inventory.count.reject','inventory.adjust','inventory.view','raw_materials.view'])]);
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='owner'",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','inventory.view','inventory.ledger.view','warehouses.view','raw_materials.view'])]);
  await q("INSERT INTO public.units(id,code,name,symbol,is_active) VALUES($1,$2,'QA raw count unit','qa',true)",[unit,'QA-COUNT-'+unit]);
  for(const raw of [rawPlus,rawMinus,rawMissing,rawMultiPlus,rawMultiMinus,rawMultiKnown,rawZeroA,rawZeroB,rawDirectPlus,rawDirectMinus,rawDirectMissing,rawDirectRollback]){
   await q("INSERT INTO public.raw_materials(id,code,name,branch_id,unit_id,default_cost,is_active) VALUES($1,$2,'QA raw count',$3,$4,$5,true)",[raw,'QA-RC-'+raw,ids.branchA,unit,raw===rawMissing||raw===rawDirectMissing?0:5]);
   await q("INSERT INTO public.raw_material_inventory(raw_material_id,branch_id,quantity,avg_cost) VALUES($1,$2,5,5)",[raw,ids.branchA]);
   await q("INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type,created_at) VALUES($1,$2,$3,$4,5,5,'opening','2020-01-01')",[raw,ids.branchA,ids.whA,'QA-LOT-'+raw]);
   await q("INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,created_at) VALUES($1,$2,$3,5,5,25,0,5,'adjustment','opening','2020-01-01')",[raw,ids.branchA,ids.whA]);
   await activateApprovedRawFixture(db,ids.branchA,ids.whA,raw);
   if(raw!==rawMissing&&raw!==rawDirectMissing)await q("INSERT INTO public.raw_material_price_events(raw_material_id,branch_id,unit_cost,reference_number,priced_at) VALUES($1,$2,$4,$3,statement_timestamp())",[raw,ids.branchA,'QA-APPROVED-'+raw,raw===rawMultiPlus||raw===rawMultiKnown||raw===rawDirectPlus?9:7]);
  }
  await q("INSERT INTO public.warehouses(id,name,branch_id,is_active) VALUES($1,'QA second same branch warehouse',$2,true)",[extraWarehouse,ids.branchA]);
  await q("INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type,created_at) VALUES($1,$2,$3,'QA-DIRECT-OTHER-LOT',2,5,'opening','2020-01-01')",[rawDirectPlus,ids.branchA,extraWarehouse]);
  await q("INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,created_at) VALUES($1,$2,$3,2,5,10,0,2,'adjustment','opening','2020-01-01')",[rawDirectPlus,ids.branchA,extraWarehouse]);
  await q("UPDATE public.raw_material_inventory SET quantity=7 WHERE raw_material_id=$1 AND branch_id=$2",[rawDirectPlus,ids.branchA]);
  const cutoffTime=alternateCutoff?(await q("SELECT CASE WHEN localtime>time '06:00' THEN '06:00' WHEN localtime>time '01:00' THEN '01:00' WHEN localtime>time '00:00:01' THEN '00:00:01' ELSE '00:00:00.001' END t"))[0].t:'00:00';
  await q("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time',$2::time,$2::time) ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[ids.branchA,cutoffTime]);
  day=(await q('SELECT private.current_fixed_business_date($1,now())::text d',[ids.branchA]))[0].d;
  oldDay=(await q('SELECT ($1::date-1)::text d',[day]))[0].d;
  await q("INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,private.business_day_fixed_cutoff($1,$2::date-1)) ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at",[ids.branchA,day]);
  await q("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0)",[ids.branchA,org,oldDay]);
  oldClose=(await q("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,$2,'closed',private.business_day_fixed_cutoff($1,$2),private.business_day_fixed_cutoff($1,$2),jsonb_build_object('success',true,'business_day_mode','fixed_time','window_start',private.business_day_fixed_cutoff($1,$2::date-1),'window_end',private.business_day_fixed_cutoff($1,$2))) RETURNING id",[ids.branchA,oldDay]))[0].id;
  oldDigest=(await q('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d;
  await q("INSERT INTO public.approval_requests(id,branch_id,requester_id,action_type,entity_type,entity_id,payload,reason,created_at,expires_at) VALUES($1,$2,$3,'discount','order',$4,'{\"discount_amount\":99}','QA old request',private.business_day_fixed_cutoff($2,$5)-interval '1 hour',now()+interval '10 minutes')",[oldApproval,ids.branchA,ids.users.cashier,ids.rows.orders.own,oldDay]);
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
  const blocked=await call("SELECT public.get_fiscal_count_document_state('create',$1,$2,NULL,'cycle',$3::jsonb) r",[ids.branchA,ids.whA,JSON.stringify([{raw_material_id:rawPlus,counted_quantity:7}])]);
  expect(blocked).toMatchObject({success:true,ready:false});
  const unauthorized=await call("SELECT public.get_fiscal_count_document_state('create',$1,$2,NULL,'cycle',$3::jsonb) r",[ids.branchA,ids.whA,JSON.stringify([{raw_material_id:rawPlus,counted_quantity:7}])],ids.users.cashier_b);
  expect(unauthorized.success).toBe(false); 
  expect((await call("SELECT public.create_stock_count($1,$2,'cycle','QA unbound',$3::jsonb) r",[ids.branchA,ids.whA,JSON.stringify([{raw_material_id:rawPlus,counted_quantity:7}])])).success).toBe(false);
  expect(await qty(rawPlus)).toBe(5);expect(await revision()).toBe(0);
  await q("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$");
  await q("CREATE OR REPLACE FUNCTION private.fiscal_raw_count_apply_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$");
  const plus=await count(rawPlus,7);
  await db.query('SAVEPOINT stale_count_document');try{
   await q('UPDATE public.stock_count_items SET counted_quantity=8 WHERE stock_count_id=$1',[plus]);
   const stale=await call('SELECT public.apply_stock_count($1) r',[plus]);
   expect(stale.success).toBe(false);expect(JSON.stringify(stale)).toMatch(/FISCAL_COUNT_DOCUMENT_(SOURCE_CHANGED|INTENT_REQUIRED)/);
   expect(await qty(rawPlus)).toBe(5);expect(await revision()).toBe(3);
  }finally{await db.query('ROLLBACK TO SAVEPOINT stale_count_document');await db.query('RELEASE SAVEPOINT stale_count_document');}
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
  expect(await revision()).toBe(8);
  const missing=await count(rawMissing,7),before=await qty(rawMissing);
  const denied=await call('SELECT public.apply_stock_count($1) r',[missing]);expect(JSON.stringify(denied)).toContain('FISCAL_RAW_COUNT_APPROVED_PRICE_UNAVAILABLE');
  expect(await qty(rawMissing)).toBe(before);expect(await revision()).toBe(11);
  const rejectedItems=JSON.stringify([{raw_material_id:rawMissing,counted_quantity:8,reason:'QA reject only'}]);
  const rejectCreate=await call("SELECT public.process_fiscal_count_document_action($1,'create',$2,$3,$4,NULL,'partial','QA reject',$5::jsonb,NULL) r",[randomUUID(),day,ids.branchA,ids.whA,rejectedItems]);
  expect(rejectCreate,JSON.stringify(rejectCreate)).toMatchObject({success:true});
  const rejectedId=rejectCreate.stock_count_id!;
  expect(await call("SELECT public.process_fiscal_count_document_action($1,'submit',$2,NULL,NULL,$3,NULL,NULL,NULL,NULL) r",[randomUUID(),day,rejectedId])).toMatchObject({success:true});
  const rejectOp=randomUUID(),reject=()=>call("SELECT public.process_fiscal_count_document_action($1,'reject',$2,NULL,NULL,$3,NULL,NULL,NULL,'QA rejected') r",[rejectOp,day,rejectedId]);
  expect(await reject()).toMatchObject({success:true,replay:false});
  expect(await reject()).toMatchObject({success:true,replay:true});
  expect(await call("SELECT public.process_fiscal_count_document_action($1,'reject',$2,NULL,NULL,$3,NULL,NULL,NULL,'changed') r",[rejectOp,day,rejectedId])).toMatchObject({success:false,error:'FISCAL_COUNT_DOCUMENT_OPERATION_CONFLICT'});
  expect(await qty(rawMissing)).toBe(before);expect(await revision()).toBe(14);
  expect((await q("SELECT status FROM public.stock_counts WHERE id=$1",[rejectedId]))[0].status).toBe('rejected');
  expect((await q("SELECT count(*)::int n FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=$1",[rejectedId]))[0].n).toBe(0);
  expect((await q('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d).toBe(oldDigest);
  expect((await q("SELECT count(*)::int n FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=$1",[missing]))[0].n).toBe(0);
  const entries=[{raw_material_id:rawMultiPlus,counted_quantity:7,reason:'QA plus counted'},{raw_material_id:rawMultiMinus,counted_quantity:4,reason:'QA minus counted'}];
  const state=async(lines:unknown[],actor=ids.users.branch_manager)=>call("SELECT public.get_fiscal_count_document_state('create',$1,$2,NULL,'cycle',$3::jsonb) r",[ids.branchA,ids.whA,JSON.stringify(lines)],actor);
  const createMulti=async(lines:unknown[])=>{
   const op=randomUUID(),create=()=>call("SELECT public.process_fiscal_count_document_action($1,'create',$2,$3,$4,NULL,'cycle','QA raw multicount',$5::jsonb,NULL) r",[op,day,ids.branchA,ids.whA,JSON.stringify(lines)]);
   const created=await create();expect(created,JSON.stringify(created)).toMatchObject({success:true,replay:false});const id=created.stock_count_id!;
   expect(await create()).toMatchObject({success:true,replay:true,stock_count_id:id});
   for(const action of ['submit','approve']){
    const op=randomUUID(),step=()=>call("SELECT public.process_fiscal_count_document_action($1,$2,$3,NULL,NULL,$4,NULL,NULL,NULL,NULL) r",[op,action,day,id]);
    expect(await step()).toMatchObject({success:true,replay:false});expect(await step()).toMatchObject({success:true,replay:true});
   }
   return id;
  };
  expect((await q('SELECT private.fiscal_raw_multicount_apply_ready($1) ok',[org]))[0].ok).toBe(false);
  expect(await state(entries)).toMatchObject({success:true,ready:false,error:'FISCAL_COUNT_DOCUMENT_NOT_READY'});
  expect((await state(entries,ids.users.cashier_b)).success).toBe(false);
  await q("CREATE OR REPLACE FUNCTION private.fiscal_raw_multicount_apply_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$");
  expect(await state(entries)).toMatchObject({success:true,ready:true,business_date:day});
  expect(await state([entries[0],entries[0]])).toMatchObject({success:true,ready:false,error:'FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED'});
  expect(await state([{...entries[0],unit_cost:0},entries[1]])).toMatchObject({success:true,ready:false,error:'FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED'});
  const multi=await createMulti(entries);expect(await revision()).toBe(17);
  await db.query('SAVEPOINT stale_multi_count_document');try{
   await q('UPDATE public.stock_count_items SET counted_quantity=8 WHERE stock_count_id=$1 AND raw_material_id=$2',[multi,rawMultiPlus]);
   const stale=await call('SELECT public.apply_stock_count($1) r',[multi]);expect(stale.success).toBe(false);expect(JSON.stringify(stale)).toMatch(/FISCAL_COUNT_DOCUMENT_(SOURCE_CHANGED|INTENT_REQUIRED)/);
   expect(await qty(rawMultiPlus)).toBe(5);expect(await qty(rawMultiMinus)).toBe(5);expect(await revision()).toBe(17);
  }finally{await db.query('ROLLBACK TO SAVEPOINT stale_multi_count_document');await db.query('RELEASE SAVEPOINT stale_multi_count_document');}
  await db.query('SAVEPOINT multi_receipt_rollback');try{
   await q("CREATE FUNCTION private.qa_multi_count_receipt_fail() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'QA_MULTICOUNT_RECEIPT_FAILURE'; END $f$; CREATE TRIGGER qa_multi_count_receipt_fail BEFORE INSERT ON private.fiscal_raw_multicount_apply_source FOR EACH ROW EXECUTE FUNCTION private.qa_multi_count_receipt_fail();");
   const failed=await call('SELECT public.apply_stock_count($1) r',[multi]);expect(failed.success).toBe(false);expect(await qty(rawMultiPlus)).toBe(5);expect(await qty(rawMultiMinus)).toBe(5);expect(await revision()).toBe(17);
  }finally{await db.query('ROLLBACK TO SAVEPOINT multi_receipt_rollback');await db.query('RELEASE SAVEPOINT multi_receipt_rollback');}
  const applied=await call('SELECT public.apply_stock_count($1) r',[multi]);expect(applied,JSON.stringify(applied)).toMatchObject({success:true,items_applied:2});
  expect(await qty(rawMultiPlus)).toBe(7);expect(await qty(rawMultiMinus)).toBe(4);expect(await revision()).toBe(18);
  const multiSources=await q("SELECT raw_material_id,approved_unit_cost::float8 cost,approved_price_source source,approved_price_ref ref,effective_date::text work_date,before_quantity::float8 before_qty,counted_quantity::float8 counted,ledger_id,journal_id FROM private.fiscal_raw_multicount_apply_source WHERE stock_count_id=$1",[multi]);
  expect(multiSources).toHaveLength(2);expect(new Set(multiSources.map(x=>x.journal_id)).size).toBe(1);
  for(const [raw,target,cost] of [[rawMultiPlus,7,9],[rawMultiMinus,4,7]] as const){
   const source=multiSources.find(x=>x.raw_material_id===raw);
   expect(source).toMatchObject({cost,source:'pricing',ref:'QA-APPROVED-'+raw,work_date:day,before_qty:5,counted:target});
   expect((await q("SELECT quantity::float8 q,unit_cost::float8 cost,total_cost::float8 value,approved_cost_basis basis FROM public.inventory_ledger WHERE id=$1",[source.ledger_id]))[0]).toEqual({q:target-5,cost,value:(target-5)*cost,basis:'approved_last_known'});
   expect((await q("SELECT unit_cost::float8 cost FROM public.raw_material_batches WHERE batch_number=$1",['QA-LOT-'+raw]))[0].cost).toBe(5);
   const report=await call("SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'inventory',NULL,'raw_material',$3,$4) r",[ids.branchA,day,raw,ids.whA],ids.users.owner);
   expect(report,JSON.stringify(report)).toMatchObject({success:true,period_side:'new',full_quantity:null,full_value:null,recorded_raw_count_movement:{success:true,recorded_count_available:true,recorded_count_documents:1,recorded_quantity_delta:target-5,recorded_approved_movement_value:(target-5)*cost,approved_price_basis:true,opening_assessed:false,full_balance:false}});
  }
  const journal=await q("SELECT l.account_id,l.debit::float8 debit,l.credit::float8 credit FROM public.journal_entry_lines l WHERE l.journal_entry_id=$1",[multiSources[0].journal_id]);
  const rm=(await q("SELECT public.resolve_account_key($1,'inventory_rm') id",[ids.branchA]))[0].id,variance=(await q("SELECT public.resolve_account_key($1,'stock_variance') id",[ids.branchA]))[0].id;
  expect(journal).toEqual(expect.arrayContaining([{account_id:rm,debit:11,credit:0},{account_id:variance,debit:0,credit:11}]));expect(journal).toHaveLength(2);
  expect((await call('SELECT public.apply_stock_count($1) r',[multi])).success).toBe(false);expect(await revision()).toBe(18);
  await db.query('SAVEPOINT multi_sibling_report');try{
   await q("UPDATE public.stock_count_items SET counted_quantity=counted_quantity+1 WHERE stock_count_id=$1 AND raw_material_id=$2",[multi,rawMultiMinus]);
   const report=await call("SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'inventory',NULL,'raw_material',$3,$4) r",[ids.branchA,day,rawMultiPlus,ids.whA],ids.users.owner);
   expect(report).toMatchObject({success:true,full_quantity:null,full_value:null,recorded_raw_count_movement:{success:false,error:'FISCAL_RAW_COUNT_REPORT_SOURCE_CHANGED'}});
  }finally{await db.query('ROLLBACK TO SAVEPOINT multi_sibling_report');await db.query('RELEASE SAVEPOINT multi_sibling_report');}
  const missingMulti=await createMulti([{raw_material_id:rawMultiKnown,counted_quantity:7,reason:'QA known'},{raw_material_id:rawMissing,counted_quantity:3,reason:'QA missing proof'}]);
  const missingResult=await call('SELECT public.apply_stock_count($1) r',[missingMulti]);expect(JSON.stringify(missingResult)).toContain('FISCAL_RAW_COUNT_APPROVED_PRICE_UNAVAILABLE');
  expect(await qty(rawMultiKnown)).toBe(5);expect(await qty(rawMissing)).toBe(5);expect(await revision()).toBe(21);
  const zeroMulti=await createMulti([{raw_material_id:rawZeroA,counted_quantity:6,reason:'QA zero net'},{raw_material_id:rawZeroB,counted_quantity:4,reason:'QA zero net'}]);
  const zeroResult=await call('SELECT public.apply_stock_count($1) r',[zeroMulti]);expect(JSON.stringify(zeroResult)).toContain('FISCAL_RAW_MULTICOUNT_NET_VARIANCE_UNSUPPORTED');
  expect(await qty(rawZeroA)).toBe(5);expect(await qty(rawZeroB)).toBe(5);expect(await revision()).toBe(24);
  expect((await q("SELECT count(*)::int n FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=ANY($1::uuid[])",[[missingMulti,zeroMulti]]))[0].n).toBe(0);
  expect((await q('SELECT private.fiscal_raw_multicount_zero_ready($1) ok',[org]))[0].ok).toBe(false);
  await q("CREATE OR REPLACE FUNCTION private.fiscal_raw_multicount_zero_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$");
  await db.query('SAVEPOINT zero_receipt_rollback');try{
   await q("CREATE FUNCTION private.qa_zero_count_receipt_fail() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'QA_ZERO_COUNT_RECEIPT_FAILURE'; END $f$; CREATE TRIGGER qa_zero_count_receipt_fail BEFORE INSERT ON private.fiscal_raw_multicount_zero_apply_source FOR EACH ROW EXECUTE FUNCTION private.qa_zero_count_receipt_fail();");
   const failed=await call('SELECT public.apply_stock_count($1) r',[zeroMulti]);expect(failed.success).toBe(false);
   expect(await qty(rawZeroA)).toBe(5);expect(await qty(rawZeroB)).toBe(5);expect(await revision()).toBe(24);
  }finally{await db.query('ROLLBACK TO SAVEPOINT zero_receipt_rollback');await db.query('RELEASE SAVEPOINT zero_receipt_rollback');}
  const zeroApplied=await call('SELECT public.apply_stock_count($1) r',[zeroMulti]);
  expect(zeroApplied,JSON.stringify(zeroApplied)).toMatchObject({success:true,items_applied:2,journal_entry_id:null});
  expect(await qty(rawZeroA)).toBe(6);expect(await qty(rawZeroB)).toBe(4);expect(await revision()).toBe(25);
  expect((await q("SELECT count(*)::int n FROM public.journal_entries WHERE reference_type='stock_count' AND reference_id=$1",[zeroMulti]))[0].n).toBe(0);
  const zeroSources=await q("SELECT raw_material_id,approved_unit_cost::float8 cost,approved_price_source source,approved_price_ref ref,effective_date::text work_date,before_quantity::float8 before_qty,counted_quantity::float8 counted,ledger_id,journal_id FROM private.fiscal_raw_multicount_zero_apply_source WHERE stock_count_id=$1",[zeroMulti]);
  expect(zeroSources).toHaveLength(2);
  for(const [raw,target] of [[rawZeroA,6],[rawZeroB,4]] as const){
   const source=zeroSources.find(x=>x.raw_material_id===raw);
   expect(source).toMatchObject({cost:7,source:'pricing',ref:'QA-APPROVED-'+raw,work_date:day,before_qty:5,counted:target,journal_id:null});
   expect((await q("SELECT quantity::float8 q,unit_cost::float8 cost,total_cost::float8 value,approved_cost_basis basis FROM public.inventory_ledger WHERE id=$1",[source.ledger_id]))[0]).toEqual({q:target-5,cost:7,value:(target-5)*7,basis:'approved_last_known'});
   const report=await call("SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'inventory',NULL,'raw_material',$3,$4) r",[ids.branchA,day,raw,ids.whA],ids.users.owner);
   expect(report,JSON.stringify(report)).toMatchObject({success:true,period_side:'new',full_quantity:null,full_value:null,recorded_raw_count_movement:{success:true,recorded_count_available:true,recorded_count_documents:1,recorded_quantity_delta:target-5,recorded_approved_movement_value:(target-5)*7,approved_price_basis:true,recorded_zero_net_documents:1,opening_assessed:false,full_balance:false}});
  }
  await db.query('SAVEPOINT zero_sibling_report');try{
   await q("UPDATE public.stock_count_items SET counted_quantity=counted_quantity+1 WHERE stock_count_id=$1 AND raw_material_id=$2",[zeroMulti,rawZeroB]);
   const report=await call("SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'inventory',NULL,'raw_material',$3,$4) r",[ids.branchA,day,rawZeroA,ids.whA],ids.users.owner);
   expect(report).toMatchObject({success:true,full_quantity:null,full_value:null,recorded_raw_count_movement:{success:false,error:'FISCAL_RAW_COUNT_REPORT_SOURCE_CHANGED'}});
  }finally{await db.query('ROLLBACK TO SAVEPOINT zero_sibling_report');await db.query('RELEASE SAVEPOINT zero_sibling_report');}
  expect((await call('SELECT public.apply_stock_count($1) r',[zeroMulti])).success).toBe(false);expect(await revision()).toBe(25);
  type Basis=Result&{unit_id?:string;price_source_digest?:string;stock_digest?:string;recorded_quantity?:number;approved_unit_cost?:number};
  const directState=async(raw:string,actor=ids.users.branch_manager,wh=ids.whA)=>call("SELECT public.get_fiscal_raw_direct_adjustment_state($1,$2,$3) r",[ids.branchA,wh,raw],actor) as Promise<Basis>;
  expect((await q("SELECT private.fiscal_raw_direct_adjustment_ready($1) ready",[org]))[0].ready).toBe(false);
  expect(await directState(rawDirectPlus)).toMatchObject({success:true,mode:'fiscal',ready:false,error:'FISCAL_RAW_DIRECT_NOT_READY'});
  expect((await directState(rawDirectPlus,ids.users.cashier_b)).success).toBe(false);
  await q("CREATE OR REPLACE FUNCTION private.fiscal_raw_direct_adjustment_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$");
  expect(await directState(rawDirectMissing)).toMatchObject({success:true,ready:false,error:'FISCAL_RAW_DIRECT_APPROVED_PRICE_UNAVAILABLE'});
  expect(await directState(rawDirectPlus,ids.users.branch_manager,ids.whB)).toMatchObject({success:true,ready:false,error:'FISCAL_RAW_DIRECT_COORDINATE_UNSUPPORTED'});
  const directPlus=await directState(rawDirectPlus),directMinus=await directState(rawDirectMinus);
  expect(directPlus,JSON.stringify(directPlus)).toMatchObject({success:true,mode:'fiscal',ready:true,business_date:day,recorded_quantity:5,approved_unit_cost:9,price_source:'pricing',unit_id:unit,price_source_digest:expect.any(String),stock_digest:expect.any(String)});
  expect(directMinus).toMatchObject({success:true,ready:true,recorded_quantity:5,approved_unit_cost:7,decrease_supported:true});
  const directPost=async(op:string,raw:string,b:Basis,target:number,reason='QA direct actual correction',actor=ids.users.branch_manager,price=b.price_source_digest,stock=b.stock_digest,unitId=b.unit_id,workDate=day)=>
   call("SELECT public.process_fiscal_raw_direct_adjustment($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) r",[op,ids.branchA,ids.whA,raw,unitId,workDate,b.recorded_quantity,target,price,stock,reason],actor);
  const plusOp=randomUUID(),minusOp=randomUUID();
  expect(await directPost(plusOp,rawDirectPlus,directPlus,7,'QA direct actual correction',ids.users.branch_manager,'0'.repeat(32))).toMatchObject({success:false,error:'FISCAL_RAW_DIRECT_SOURCE_CHANGED'});
  expect(await directPost(plusOp,rawDirectPlus,directPlus,7,'QA direct actual correction',ids.users.branch_manager,directPlus.price_source_digest,'0'.repeat(32))).toMatchObject({success:false,error:'FISCAL_RAW_DIRECT_SOURCE_CHANGED'});
  expect(await directPost(plusOp,rawDirectPlus,directPlus,7,'QA direct actual correction',ids.users.cashier_b)).toMatchObject({success:false,error:'NOT_ALLOWED'});
  expect(await qty(rawDirectPlus)).toBe(5);expect(await revision()).toBe(25);
  for(const [raw,basis,target,cost,op] of [[rawDirectPlus,directPlus,7,9,plusOp],[rawDirectMinus,directMinus,3,7,minusOp]] as const){
   const applied=await directPost(op,raw,basis,target);expect(applied,JSON.stringify(applied)).toMatchObject({success:true,replay:false,recorded_quantity:target,approved_unit_cost:cost,quantity_delta:target-5,movement_value:(target-5)*cost});
   expect(await qty(raw)).toBe(target);
   const proof=(await q("SELECT * FROM private.fiscal_raw_direct_adjustment_receipt WHERE operation_id=$1",[op]))[0];
   expect(proof).toMatchObject({price_source_digest:basis.price_source_digest,price_source:expect.objectContaining({source_kind:'raw_material_price_events',reference_number:'QA-APPROVED-'+raw}),before_quantity:expect.any(String),after_quantity:expect.any(String)});
   const windows=(await q("SELECT private.business_day_fixed_cutoff($1,$2::date-1) start,private.business_day_fixed_cutoff($1,$2::date) cutoff",[ids.branchA,day]))[0];
   expect(proof.window_start).toEqual(windows.start);expect(proof.window_end).toEqual(windows.cutoff);
   expect((await q("SELECT quantity::float8 q,unit_cost::float8 cost,total_cost::float8 value,reference_type FROM public.inventory_ledger WHERE id=$1",[proof.ledger_id]))[0]).toEqual({q:target-5,cost,value:(target-5)*cost,reference_type:'raw_direct_adjustment'});
   const journal=await q("SELECT account_id,debit::float8 debit,credit::float8 credit FROM public.journal_entry_lines WHERE journal_entry_id=$1",[proof.journal_id]);
   const movement=(target-5)*cost;
   expect(journal).toEqual(expect.arrayContaining([{account_id:rm,debit:Math.max(movement,0),credit:Math.max(-movement,0)},{account_id:variance,debit:Math.max(-movement,0),credit:Math.max(movement,0)}]));expect(journal).toHaveLength(2);
   expect(await directPost(op,raw,basis,target)).toEqual({...applied,replay:true});
   expect(await directPost(op,raw,basis,target,'QA changed reason')).toMatchObject({success:false,error:'FISCAL_RAW_DIRECT_OPERATION_CONFLICT'});
   const report=await call("SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'inventory',NULL,'raw_material',$3,$4) r",[ids.branchA,day,raw,ids.whA],ids.users.owner);
   expect(report,JSON.stringify(report)).toMatchObject({success:true,period_side:'new',full_quantity:null,full_value:null,recorded_raw_direct_adjustment_movement:{success:true,recorded_adjustment_available:true,recorded_adjustment_documents:1,recorded_quantity_delta:target-5,recorded_approved_movement_value:movement,approved_price_basis:true,opening_assessed:false,full_balance:false}});
  }
  await db.query('SAVEPOINT direct_report_source_changed');try{
   await q("UPDATE public.inventory_ledger SET reference_number='QA-TAMPER' WHERE reference_type='raw_direct_adjustment' AND reference_id=$1",[plusOp]);
   const changed=await call("SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'inventory',NULL,'raw_material',$3,$4) r",[ids.branchA,day,rawDirectPlus,ids.whA],ids.users.owner);
   expect(changed).toMatchObject({success:true,full_quantity:null,full_value:null,recorded_raw_direct_adjustment_movement:{success:false,error:'FISCAL_RAW_DIRECT_REPORT_SOURCE_CHANGED'}});
  }finally{await db.query('ROLLBACK TO SAVEPOINT direct_report_source_changed');await db.query('RELEASE SAVEPOINT direct_report_source_changed');}
  expect(await revision()).toBe(27);
  expect((await q("SELECT quantity::float8 q,unit_cost::float8 cost FROM public.raw_material_batches WHERE batch_number='QA-DIRECT-OTHER-LOT'"))[0]).toEqual({q:2,cost:5});
  expect((await q("SELECT unit_cost::float8 cost FROM public.raw_material_batches WHERE batch_number=$1",['QA-LOT-'+rawDirectPlus]))[0].cost).toBe(5);
  expect((await q("SELECT unit_cost::float8 cost FROM public.raw_material_batches WHERE batch_number=$1",['QA-LOT-'+rawDirectMinus]))[0].cost).toBe(5);
  const rollbackBasis=await directState(rawDirectRollback);await db.query('SAVEPOINT direct_receipt_failure');try{
   await q("CREATE FUNCTION private.qa_direct_receipt_fail() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'QA_RAW_DIRECT_RECEIPT_FAILURE'; END $f$; CREATE TRIGGER qa_direct_receipt_fail BEFORE INSERT ON private.fiscal_raw_direct_adjustment_receipt FOR EACH ROW EXECUTE FUNCTION private.qa_direct_receipt_fail();");
   await expect(directPost(randomUUID(),rawDirectRollback,rollbackBasis,7)).rejects.toThrow();
   expect(await qty(rawDirectRollback)).toBe(5);expect(await revision()).toBe(27);
  }finally{await db.query('ROLLBACK TO SAVEPOINT direct_receipt_failure');await db.query('RELEASE SAVEPOINT direct_receipt_failure');}
  expect((await q("SELECT count(*)::int n FROM public.inventory_ledger WHERE raw_material_id=$1 AND reference_type='raw_direct_adjustment'",[rawDirectRollback]))[0].n).toBe(0);
  expect((await q('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d).toBe(oldDigest);


  expect((await q('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d).toBe(oldDigest);

 });
 it('records a new original workday price event idempotently, without stock movement or an old-period rewrite',async ctx=>{
  if(!available)return ctx.skip();
  const priced=rawPlus;const ordinaryRaw=randomUUID();
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='branch_manager'",[JSON.stringify(['raw_materials.manage'])]);
  await q("INSERT INTO public.raw_materials(id,code,name,branch_id,unit_id,default_cost,is_active) VALUES($1,$2,'QA ordinary raw',$3,$4,4,true)",[ordinaryRaw,randomUUID(),ids.branchB,unit]);
  expect(await call("SELECT public.set_raw_material_price($1,$2,6,'QA ordinary raw price') r",[ordinaryRaw,ids.branchB],ids.users.super_admin)).toMatchObject({success:true});
  const legacy=await runAs(db,ids.users.branch_manager,"SELECT public.set_raw_material_price($1,$2,8,'QA unbound raw price') r",[priced,ids.branchA]);
  expect(legacy.error).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
  const initial=await call("SELECT public.get_fiscal_raw_price_state($1,$2) r",[ids.branchA,priced]);
  expect(initial).toMatchObject({success:true,ready:false,error:'FISCAL_RAW_PRICE_NOT_READY'});
  await q("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$");
  await q("CREATE OR REPLACE FUNCTION private.fiscal_raw_price_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$");
  const basis=await call("SELECT public.get_fiscal_raw_price_state($1,$2) r",[ids.branchA,priced]) as Result&{business_date:string;source_digest:string};
  expect(basis).toMatchObject({success:true,ready:true,business_date:day,source_digest:expect.stringMatching(/^[0-9a-f]{32}$/)});
  const payload=[randomUUID(),ids.branchA,priced,day,basis.source_digest,8.123456,'QA exact approved price'];
  const r0=await revision(),q0=await qty(priced);
  const eventCount=Number((await q("SELECT count(*) n FROM public.raw_material_price_events WHERE raw_material_id=$1",[priced]))[0].n);
  const post=()=>call("SELECT public.process_fiscal_raw_price($1,$2,$3,$4,$5,$6,$7) r",payload);
  const actual=await post();expect(actual,JSON.stringify(actual)).toMatchObject({success:true,replay:false,business_date:day,unit_cost:8.123456,financial_posting:false});
  expect(await post()).toMatchObject({success:true,replay:true,unit_cost:8.123456});
  expect(await revision()).toBe(r0+1);expect(await qty(priced)).toBe(q0);
  expect(Number((await q("SELECT count(*) n FROM public.raw_material_price_events WHERE raw_material_id=$1",[priced]))[0].n)).toBe(eventCount+1);
  expect((await q("SELECT default_cost::float8 cost FROM public.raw_materials WHERE id=$1",[priced]))[0].cost).toBe(8.12);
  expect((await q("SELECT unit_cost::float8 cost FROM public.raw_material_price_events WHERE id=(SELECT event_id FROM private.fiscal_raw_price_operation WHERE operation_id=$1)",[payload[0]]))[0].cost).toBe(8.123456);
  expect(await call("SELECT public.process_fiscal_raw_price($1,$2,$3,$4,$5,$6,$7) r",[...payload.slice(0,5),9,payload[6]])).toMatchObject({success:false,error:'FISCAL_RAW_PRICE_OPERATION_CONFLICT'});
  expect(await call("SELECT public.process_fiscal_raw_price($1,$2,$3,$4,$5,$6,$7) r",[randomUUID(),...payload.slice(1)])).toMatchObject({success:false,error:'FISCAL_RAW_PRICE_SOURCE_CHANGED'});
  expect((await q("SELECT unit_cost::float8 cost FROM private.stock_count_raw_price($1,ARRAY[$2]::uuid[],statement_timestamp())",[ids.branchA,priced]))[0].cost).toBe(8.123456);
  const secondBasis=await call("SELECT public.get_fiscal_raw_price_state($1,$2) r",[ids.branchA,priced]) as Result&{source_digest:string};
  const secondId=randomUUID();
  expect(await call("SELECT public.process_fiscal_raw_price($1,$2,$3,$4,$5,$6,$7) r",[secondId,ids.branchA,priced,day,secondBasis.source_digest,8.123499,'QA second exact approved price'])).toMatchObject({success:true,replay:false,unit_cost:8.123499});
  expect(await post()).toMatchObject({success:true,replay:true,unit_cost:8.123456});
  expect((await q("SELECT unit_cost::float8 cost FROM private.stock_count_raw_price($1,ARRAY[$2]::uuid[],statement_timestamp())",[ids.branchA,priced]))[0].cost).toBe(8.123499);
  expect(Number((await q("SELECT count(*) n FROM public.raw_material_price_events WHERE raw_material_id=$1",[priced]))[0].n)).toBe(eventCount+2);
  expect(await revision()).toBe(r0+2);
  // Separate ordinary catalog change is still captured by its original trigger.
  const ordinaryCount=Number((await q("SELECT count(*) n FROM public.raw_material_price_events WHERE raw_material_id=$1",[ordinaryRaw]))[0].n);
  await q("UPDATE public.raw_materials SET default_cost=9 WHERE id=$1",[ordinaryRaw]);
  expect(Number((await q("SELECT count(*) n FROM public.raw_material_price_events WHERE raw_material_id=$1",[ordinaryRaw]))[0].n)).toBe(ordinaryCount+1);
  const fresh=await call("SELECT public.get_fiscal_raw_price_state($1,$2) r",[ids.branchA,priced]) as Result&{source_digest:string};
  expect(await call("SELECT public.process_fiscal_raw_price($1,$2,$3,$4,$5,$6,$7) r",[randomUUID(),ids.branchA,priced,oldDay,fresh.source_digest,9,'QA stale old day'])).toMatchObject({success:false,error:'FISCAL_RAW_PRICE_DATE_UNVERIFIED'});
  expect(await call("SELECT public.get_fiscal_raw_price_state($1,$2) r",[ids.branchA,priced],ids.users.cashier_b)).toMatchObject({success:false,error:'NOT_ALLOWED'});
  await db.query('SAVEPOINT raw_price_receipt_failure');try{
   await q("CREATE FUNCTION private.qa_raw_price_receipt_fail() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'QA_RAW_PRICE_RECEIPT_FAILURE'; END $f$; CREATE TRIGGER qa_raw_price_receipt_fail BEFORE INSERT ON private.fiscal_raw_price_operation FOR EACH ROW EXECUTE FUNCTION private.qa_raw_price_receipt_fail();");
   await expect(call("SELECT public.process_fiscal_raw_price($1,$2,$3,$4,$5,$6,$7) r",[randomUUID(),ids.branchA,priced,day,fresh.source_digest,9,'QA rollback price'])).rejects.toThrow();
   expect(await revision()).toBe(r0+2);
   expect(Number((await q("SELECT count(*) n FROM public.raw_material_price_events WHERE raw_material_id=$1",[priced]))[0].n)).toBe(eventCount+2);
  }finally{await db.query('ROLLBACK TO SAVEPOINT raw_price_receipt_failure');await db.query('RELEASE SAVEPOINT raw_price_receipt_failure');}
  expect((await q('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d).toBe(oldDigest);
  expect((await q("SELECT has_function_privilege('anon','public.process_fiscal_raw_price(uuid,uuid,uuid,date,text,numeric,text)','execute') anon,has_function_privilege('service_role','public.process_fiscal_raw_price(uuid,uuid,uuid,date,text,numeric,text)','execute') service"))[0]).toEqual({anon:false,service:false});
 });
 it('binds actual manager request, duplicate, decision and consumption to its current branch workday',async ctx=>{
  if(!available)return ctx.skip();
  const base=await revision(),order=ids.rows.orders.own;
  const request=(amount:number,actor=ids.users.cashier)=>call("SELECT public.request_manager_approval('discount','order',$1,jsonb_build_object('discount_amount',$2::numeric),'QA current approval') r",[order,amount],actor) as Promise<Result&{request_id:string;status:string;duplicate?:boolean}>;
  expect((await q('SELECT private.fiscal_manager_approval_ready($1) ok',[org]))[0].ok).toBe(false);
  await expect(request(1)).rejects.toThrow();
  await q("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$; CREATE OR REPLACE FUNCTION private.fiscal_manager_approval_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$");
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='branch_manager'",[JSON.stringify(['approvals.review'])]);
  await expect(request(99)).rejects.toThrow();
  await expect(call("SELECT public.decide_manager_approval($1,true,'QA old decision') r",[oldApproval])).rejects.toThrow();
  expect((await q('SELECT status FROM public.approval_requests WHERE id=$1',[oldApproval]))[0].status).toBe('pending');
  expect(await revision()).toBe(base);
  expect(await request(1,ids.users.cashier_b)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
  const req=await request(1);expect(req).toMatchObject({success:true,status:'pending'});expect(req.request_id).toBeTruthy();
  expect(await request(1)).toMatchObject({success:true,request_id:req.request_id,status:'pending',duplicate:true});
  expect(await revision()).toBe(base+1);
  expect(await call("SELECT public.decide_manager_approval($1,true,'QA manager decision') r",[req.request_id],ids.users.cashier)).toMatchObject({success:false});
  expect(await call("SELECT public.decide_manager_approval($1,true,'QA manager decision') r",[req.request_id])).toMatchObject({success:true,status:'approved'});
  const consume=()=>call("SELECT public.consume_manager_approval($1,'discount',$2) r",[req.request_id,order],ids.users.cashier);
  expect(await consume()).toMatchObject({success:true});expect(await consume()).toMatchObject({success:false,error:'APPROVAL_REQUIRED',status:'consumed'});
  expect(await revision()).toBe(base+3);
  const events=await q('SELECT status,previous_status,actor_id,work_date::text AS work_day,committed_revision::int rev FROM private.fiscal_manager_approval_event WHERE request_id=$1 ORDER BY committed_revision',[req.request_id]);
  expect(events).toEqual([{status:'pending',previous_status:null,actor_id:ids.users.cashier,work_day:day,rev:base+1},{status:'approved',previous_status:'pending',actor_id:ids.users.branch_manager,work_day:day,rev:base+2},{status:'consumed',previous_status:'approved',actor_id:ids.users.cashier,work_day:day,rev:base+3}]);
  const reject=await request(2);expect(await call("SELECT public.decide_manager_approval($1,false,'QA rejected') r",[reject.request_id])).toMatchObject({success:true,status:'rejected'});
  expect(await revision()).toBe(base+5);
  await db.query('SAVEPOINT approval_scope_transfer');try{
   await expect(q("UPDATE public.approval_requests SET branch_id=$2,entity_id=$3 WHERE id=$1",[req.request_id,ids.branchB,ids.rows.orders.other])).rejects.toThrow('FISCAL_MANAGER_APPROVAL_SCOPE_UNKNOWN');
  }finally{await db.query('ROLLBACK TO SAVEPOINT approval_scope_transfer');await db.query('RELEASE SAVEPOINT approval_scope_transfer');}
  expect(await revision()).toBe(base+5);
  expect((await q("SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1",[oldClose]))[0].d).toBe(oldDigest);
 });

});
