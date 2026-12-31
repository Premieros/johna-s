/** Actual private inventory source reader, disposable synthetic evidence only. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success:boolean;ready?:boolean;observed_only?:boolean;error?:string;sources?:Array<Record<string,unknown>>;
 cutover_observations?:Array<Record<string,unknown>>;debt_observations?:Array<Record<string,unknown>>;debt_settlement_observations?:Array<Record<string,unknown>>};
describe.skipIf(!local)('inert private inventory evidence inspection',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',other='',raw='',unit='',rawLot='',productLot='',unitLot='',opening='',issue='',returned='',productMove='',unitMove='',foreign='',debt='',settlement='';
 const end='2025-12-31',stamp='2025-12-31T20:00:00Z';
 async function ins(sql:string,args:unknown[]){return (await db.query<{id:string}>(sql,args)).rows[0].id.toString();}
 async function inspect(actor:string,o=org){
  await db.query("SELECT set_config('app.user_id',$1,true)",[actor]);
  try{return (await db.query<{result:Result}>('SELECT private.fiscal_inspect_inventory_evidence($1,$2) result',[o,end])).rows[0].result;}
  finally{await db.query('RESET app.user_id');}
 }
 async function records(){
  return (await db.query(`SELECT 'raw_lot' kind,id::text,md5(to_jsonb(b)::text) digest FROM public.raw_material_batches b WHERE id=$1
   UNION ALL SELECT 'product_lot',id::text,md5(to_jsonb(b)::text) FROM public.inventory_batches b WHERE id=$2
   UNION ALL SELECT 'unit_lot',id::text,md5(to_jsonb(b)::text) FROM public.inventory_unit_batches b WHERE id=$3
   UNION ALL SELECT 'ledger',id::text,md5(to_jsonb(l)::text) FROM public.inventory_ledger l WHERE id=ANY($4::bigint[])
   UNION ALL SELECT 'unit_move',id::text,md5(to_jsonb(l)::text) FROM public.inventory_unit_entries l WHERE id=$5
   UNION ALL SELECT 'debt',id::text,md5(to_jsonb(d)::text) FROM public.raw_fifo_debts d WHERE id=$6
   UNION ALL SELECT 'settlement',id::text,md5(to_jsonb(x)::text) FROM public.raw_fifo_settlements x WHERE id=$7 ORDER BY kind,id`,
    [rawLot,productLot,unitLot,[opening,issue,returned,productMove,foreign],unitMove,debt,settlement])).rows;
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].id;
  other=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchB])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions=(permissions-'inventory.view'-'raw_materials.view'-'inventory.ledger.view'-'warehouses.view'-'reports.costing')||$1::jsonb WHERE role='owner'",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'])]);
  await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,evidence_revision,first_period_start) VALUES($1,$2,0,$3)',[ids.branchA,org,end]);
  await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
   VALUES($1,$2,'closed','2026-01-01T01:00:00Z','2026-01-01T01:00:00Z',$3)`,[ids.branchA,end,{success:true,business_day_mode:'fixed_time',window_start:'2025-12-31T06:00:00Z',window_end:'2026-01-01T01:00:00Z',cash_after_outflows:0,payment_methods:[]}]);
  raw=await ins("INSERT INTO public.raw_materials(code,name,branch_id) VALUES($1,'QA raw evidence',$2) RETURNING id",['QA-'+randomUUID(),ids.branchA]);
  unit=await ins("INSERT INTO public.inventory_units(code,name,branch_id) VALUES($1,'QA unit evidence',$2) RETURNING id",['QA-'+randomUUID(),ids.branchA]);
  rawLot=await ins(`INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type,source_id,created_at)
   VALUES($1,$2,$3,'QA-R',7,0,'purchase',$4,$5) RETURNING id`,[raw,ids.branchA,ids.whA,ids.purchA,stamp]);
  productLot=await ins(`INSERT INTO public.inventory_batches(product_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type,source_id,created_at)
   VALUES($1,$2,$3,'QA-P',4,3,'purchase',$4,$5) RETURNING id`,[ids.prodA,ids.branchA,ids.whA,ids.purchA,stamp]);
  unitLot=await ins(`INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,created_at)
   VALUES($1,$2,$3,'QA-U',2,0,$4) RETURNING id`,[unit,ids.branchA,ids.whA,stamp]);
  opening=await ins(`INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,created_at)
   VALUES($1,$2,$3,'QA-R',10,0,0,0,10,'adjustment','opening_balance',$4) RETURNING id`,[raw,ids.branchA,ids.whA,stamp]);
  issue=await ins(`INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,reference_id,created_at,
    approved_cost_basis,approved_price_source,approved_price_at,approved_cost_recorded_at)
   VALUES($1,$2,$3,'QA-R',-3,0,0,10,7,'sale','sale',$4,$5,'approved_last_known','catalog_zero',$5,$5) RETURNING id`,[raw,ids.branchA,ids.whA,ids.saleA,stamp]);
  returned=await ins(`INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,reference_id,created_at)
   VALUES($1,$2,$3,'QA-R',1,0,0,7,8,'refund','sale',$4,$5) RETURNING id`,[raw,ids.branchA,ids.whA,ids.saleA,stamp]);
  productMove=await ins(`INSERT INTO public.inventory_ledger(product_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,total_cost,entry_type,reference_type,reference_id,created_at)
   VALUES($1,$2,$3,'QA-P',4,3,12,'purchase','purchase',$4,$5) RETURNING id`,[ids.prodA,ids.branchA,ids.whA,ids.purchA,stamp]);
  unitMove=await ins(`INSERT INTO public.inventory_unit_entries(unit_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,entry_type,reference_type,reference_id,created_at)
   VALUES($1,$2,$3,'QA-U',2,0,'production','production_order',$4,$5) RETURNING id`,[unit,ids.branchA,ids.whA,randomUUID(),stamp]);
  foreign=await ins(`INSERT INTO public.inventory_ledger(product_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,entry_type,created_at)
   VALUES($1,$2,$3,99,99,9801,'purchase',$4) RETURNING id`,[ids.prodB,ids.branchB,ids.whB,stamp]);
  debt=await ins(`INSERT INTO public.raw_fifo_debts(source_ledger_id,raw_material_id,branch_id,warehouse_id,debt_quantity,settled_quantity,source_created_at,created_at)
   VALUES($1,$2,$3,$4,3,1,$5,$5) RETURNING id`,[issue,raw,ids.branchA,ids.whA,stamp]);
  settlement=await ins(`INSERT INTO public.raw_fifo_settlements(debt_id,receipt_ledger_id,quantity,unit_cost,total_cost,created_at)
   VALUES($1,$2,1,0,0,$3) RETURNING id`,[debt,returned,stamp]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('requires owner and original inventory/cost rights; not app executable',async ctx=>{
  if(!available)return ctx.skip();expect(await inspect(ids.users.owner)).toEqual({success:false,error:'FISCAL_INVENTORY_AUTH_REQUIRED'});
  expect(await inspect(ids.users.owner,other)).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect(await inspect(ids.users.super_admin)).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect((await db.query("SELECT has_function_privilege('authenticated','private.fiscal_inspect_inventory_evidence(uuid,date)','EXECUTE') auth,has_function_privilege('anon','private.fiscal_inspect_inventory_evidence(uuid,date)','EXECUTE') anon,has_function_privilege('service_role','private.fiscal_inspect_inventory_evidence(uuid,date)','EXECUTE') service")).rows[0]).toEqual({auth:false,anon:false,service:false});
  await db.query(`UPDATE public.roles SET permissions=permissions||'["inventory.view","raw_materials.view","inventory.ledger.view","warehouses.view","reports.costing"]'::jsonb WHERE role='owner'`);
 });
 it('actual source inspection distinguishes mutable lots, recorded approved zero, unknown zero, exact linked movements and current debt from verified history',async ctx=>{
  if(!available)return ctx.skip();const before=await records(),r=await inspect(ids.users.owner);
  expect(r).toMatchObject({success:true,ready:false,observed_only:true});const rows=r.sources!;
  const find=(id:string)=>rows.find(x=>x.id===id);
  expect(find(rawLot)).toMatchObject({kind:'raw_lot',observed_quantity:7,observed_unit_cost:0,cost_evidence:'ZERO_PROVENANCE_UNVERIFIED',verified_opening_quantity:null,verified_closing_quantity:null,blocker:'CURRENT_LOT_NOT_HISTORICAL'});
  expect(find(productLot)).toMatchObject({kind:'product_lot',observed_quantity:4,verified_value:null});
  expect(find(unitLot)).toMatchObject({kind:'unit_lot',observed_quantity:2,historical_unit_verified:false});
  expect(find(opening)).toMatchObject({kind:'raw_movement',observed_quantity:10,cost_evidence:'ZERO_PROVENANCE_UNVERIFIED',scoped_reference_id:null,verified_opening_quantity:null});
  expect(find(issue)).toMatchObject({kind:'raw_movement',observed_quantity:-3,observed_unit_cost:0,cost_evidence:'RECORDED_APPROVED_ZERO',approved_source:'catalog_zero',scoped_reference_id:ids.saleA,reference_verified_as_of:false,observed_work_date:end,verified_value:null});
  expect(find(returned)).toMatchObject({entry_type:'refund',scoped_reference_id:ids.saleA,observed_quantity:1,cost_evidence:'ZERO_PROVENANCE_UNVERIFIED'});
  expect(find(productMove)).toMatchObject({kind:'product_movement',scoped_reference_id:ids.purchA,observed_total_cost:12});
  expect(find(unitMove)).toMatchObject({kind:'unit_movement',reference_recorded:true,scoped_reference_id:null,verified_closing_quantity:null});
  expect(find(foreign)).toBeUndefined();
  expect(r.debt_observations!.find(x=>x.id===debt)).toMatchObject({recorded_debt_quantity:3,current_settled_quantity:1,verified_historical_debt:null});
  expect(r.debt_settlement_observations!.find(x=>x.id===settlement)).toMatchObject({debt_id:debt,recorded_quantity:1,verified_historical_settlement:null,blocker:'RAW_DEBT_SETTLEMENT_CUTOFF_UNVERIFIED'});
  expect(r.cutover_observations!.every(x=>x.branch_id===ids.branchA)).toBe(true);
  for(const row of rows.filter(x=>[rawLot,productLot,unitLot,opening,issue,returned,productMove,unitMove].includes(String(x.id))))expect(before.some(y=>y.id===row.id&&y.digest===row.digest)).toBe(true);
  expect(await inspect(ids.users.owner)).toEqual(r);expect(await records()).toEqual(before);
  expect((await db.query('SELECT private.fiscal_stage_ready($1) ready',[org])).rows[0].ready).toBe(false);
  expect((await db.query('SELECT count(*)::int n FROM private.fiscal_verified_branch_packet')).rows[0].n).toBe(0);
 });
});