/** Native, owned disposable DB only: exact selected inventory holding source.
 * No live confirmation, balance, closure, permissions or data.
 */
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {attachRawComponentToUnit} from './componentTestFixtures';
import {activateApprovedRawFixture,installApprovedRawWriterFixture} from './approvedRawWriterFixture';

const originalUrl=getDbUrl();
let enabled=false;
try{enabled=process.env.GITHUB_ACTIONS==='true'&&process.env.CI==='true'&&['localhost','127.0.0.1','[::1]'].includes(new URL(originalUrl).hostname);}catch{/* hosted native only */}
type Result={success?:boolean;error?:string;detail?:string;capture_id?:string;capture_reference?:string;proposal_digest?:string;review_reference?:string;receipt_id?:string;replay?:boolean;shift_id?:string;sale_id?:string;daily_close_id?:string;historically_certified?:boolean;purchase_id?:string;source_digest?:string};
describe.skipIf(!enabled).each(['legacy','approved'] as const)('private selected native inventory holding manifest (%s)',engine=>{
 let control:pg.Client,a:pg.Client,b:pg.Client,observer:pg.Client,ids:RlsIds;
 const database='qa_selected_inventory_manifest_'+randomUUID().replace(/-/g,'');
 let created=false,org='',otherOrg='';
 const product=randomUUID(),unit=randomUUID(),stockProduct=randomUUID(),rawStock=randomUUID(),rawMeasure=randomUUID(),supplierCustomer=randomUUID();
 const mixedProduct=randomUUID(),mixedRaw=randomUUID();let mixedUnit='',mixedProductLot='',mixedRawLot='',mixedPurchase='',mixedOperation='';
 const rawBatchA=randomUUID(),rawBatchB=randomUUID();let rawBatchLotA='',rawBatchLotB='',rawBatchPurchase='',rawBatchOperation='';
 const batchProductA=randomUUID(),batchProductB=randomUUID();let batchUnitA='',batchUnitB='',batchLotA='',batchLotB='',batchPurchase='',batchOperation='';
 let productPurchase='',rawPurchase='',productLot='',rawLot='';
 const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
 async function actor(db:pg.Client,id:string,sql:string,args:unknown[]=[]):Promise<Result>{
  await db.query("SELECT set_config('app.user_id',$1,true)",[id]);
  try{return (await db.query<{r:Result}>(sql,args)).rows[0].r;}
  finally{await db.query('RESET app.user_id').catch(()=>{});}
 }
 async function operation(db:pg.Client,id:string,sql:string,args:unknown[]=[]){
  const r=await runAsPersist(db,id,sql,args);expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 }
 async function rev(){
  return Number((await observer.query<{n:string}>('SELECT evidence_revision::text n FROM private.fiscal_period_registry WHERE branch_id=$1',[ids.branchA])).rows[0].n);
 }
 async function receipts(){
  return (await observer.query<{n:number}>('SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1',[org])).rows[0].n;
 }
 async function qty(){
  return Number((await observer.query<{n:string}>('SELECT COALESCE(sum(quantity),0)::text n FROM public.inventory_unit_batches WHERE unit_id=$1 AND warehouse_id=$2',[unit,ids.whA])).rows[0].n);
 }
 async function sale(db:pg.Client,shift:string){
  return operation(db,ids.users.cashier,`SELECT public.process_sale(
   p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
   p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,p_paid_amount := 20,
   p_payment_method := 'cash',p_status := 'completed',p_items := $4::jsonb,p_shift_id := $5,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,
   ['QA-PROSPECTIVE-'+randomUUID(),ids.branchA,ids.whA,items,shift]);
 }
 async function open(db:pg.Client){return operation(db,ids.users.cashier,"SELECT public.open_shift($1,0,'QA prospective actual opening') r",[ids.branchA]);}
 beforeAll(async()=>{
  if(!/^qa_selected_inventory_manifest_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
  control=openDb(originalUrl);await control.connect();await control.query('CREATE DATABASE "'+database+'"');created=true;
  const url=new URL(originalUrl);url.pathname='/'+database;const dbUrl=url.toString();
  const migrate=(args:string[])=>execFileSync(process.execPath,['scripts/db/apply-migration.js',...args],{env:{...process.env,SUPABASE_DB_URL:dbUrl},encoding:'utf8',maxBuffer:20*1024*1024});
  migrate(['--file','supabase/ci/stub_auth.sql']);migrate(['--dir','supabase/migrations']);
  for(const path of ['supabase/ci/disable_subscription_guard.sql','supabase/ci/seed_raw_material_branch.sql','supabase/ci/permission_first_role_fixture.sql'])migrate(['--file',path]);
  a=openDb(dbUrl);b=openDb(dbUrl);observer=openDb(dbUrl);for(const db of [a,b,observer]){await db.connect();await db.query("SET TIME ZONE 'Africa/Cairo'");}
  await observer.query('BEGIN');if(engine==='approved')await installApprovedRawWriterFixture(observer,dbUrl);ids=await seedRlsFixture(observer);expect(await canImpersonate(observer)).toBe(true);
  org=(await observer.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  otherOrg=(await observer.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchB])).rows[0].organization_id;
  await observer.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','branch_manager','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','inventory.view','raw_materials.view','warehouses.view','inventory.ledger.view','reports.costing','purchases.view'])]);
  await observer.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='owner'",[JSON.stringify(['customers.view','suppliers.view','accounting.treasury.transfer','pos.view','pos.kds_view','shifts.view','waste.view','approvals.review','purchases.requests','purchases.rfq','purchases.receiving','production.manage'])]);
  await observer.query("UPDATE public.roles SET permissions=COALESCE(permissions,'[]'::jsonb)||'[\"sales.refund.create\"]'::jsonb WHERE role='cashier' AND NOT COALESCE(permissions,'[]'::jsonb) ? 'sales.refund.create'");
  // Retire the synthetic RLS probe order before actual setup; not an operational order.
  await observer.query("UPDATE public.orders SET status='cancelled' WHERE branch_id=$1 AND status IN ('open','held')",[ids.branchA]);
  await observer.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[ids.whA,ids.branchA]);
  await observer.query('INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,$3,10,20,true)',[product,'QA prospective actual product',ids.branchA]);
  await observer.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA prospective unit','ready',$3,10,20,true)",[unit,'QA-PROSPECTIVE-'+unit,ids.branchA]);
  await observer.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[product,unit]);
  await observer.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,10,10)',[unit,ids.branchA,ids.whA]);
  await attachRawComponentToUnit(observer,unit,ids.branchA,ids.whA,10,10);
  await observer.query('UPDATE public.settings SET tax_enabled=false,tax_rate=0');
  // Separate native unconsumed purchase coordinate from operational final sale.
  await observer.query("INSERT INTO public.suppliers(id,name,branch_id) VALUES($1,'QA inventory supplier',$2)",[supplierCustomer,ids.branchA]);
  await observer.query("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,'QA directly purchased product',$2,7,12,true)",[stockProduct,ids.branchA]);
  await observer.query("INSERT INTO public.product_units(product_id,unit_name,conversion_factor,sale_price,cost_price,is_base) SELECT $1,'piece',1,12,7,true WHERE NOT EXISTS(SELECT 1 FROM public.product_units WHERE product_id=$1 AND is_base)",[stockProduct]);
  for(const id of [batchProductA,batchProductB,mixedProduct]){
   await observer.query("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active,product_type) VALUES($1,'QA batch selected product',$2,0,12,true,'ready')",[id,ids.branchA]);
   await observer.query("INSERT INTO public.product_units(product_id,unit_name,conversion_factor,sale_price,cost_price,is_base) SELECT $1,'piece',1,12,7,true WHERE NOT EXISTS(SELECT 1 FROM public.product_units WHERE product_id=$1 AND is_base)",[id]);
  }
  batchUnitA=(await observer.query<{id:string}>("SELECT id FROM public.product_units WHERE product_id=$1 AND is_base",[batchProductA])).rows[0].id;
  batchUnitB=(await observer.query<{id:string}>("SELECT id FROM public.product_units WHERE product_id=$1 AND is_base",[batchProductB])).rows[0].id;
  mixedUnit=(await observer.query<{id:string}>("SELECT id FROM public.product_units WHERE product_id=$1 AND is_base",[mixedProduct])).rows[0].id;
  await observer.query("INSERT INTO public.units(id,code,name,symbol,is_active) VALUES($1,$2,'Gram','جم',true)",[rawMeasure,'QA-G-'+rawMeasure]);
  await observer.query("INSERT INTO public.raw_materials(id,code,name,unit_id,min_stock,default_cost,is_active,branch_id) VALUES($1,$2,'QA directly purchased raw',$3,0,0,true,$4)",[rawStock,'QA-RAW-'+rawStock,rawMeasure,ids.branchA]);
  for(const id of [rawBatchA,rawBatchB,mixedRaw])await observer.query("INSERT INTO public.raw_materials(id,code,name,unit_id,min_stock,default_cost,is_active,branch_id) VALUES($1,$2,'QA batch purchased raw',$3,0,0,true,$4)",[id,'QA-RAW-BATCH-'+id,rawMeasure,ids.branchA]);
  if(engine==='approved')for(const id of [rawStock,rawBatchA,rawBatchB,mixedRaw])await activateApprovedRawFixture(observer,ids.branchA,ids.whA,id);
  const activation=(await observer.query<{n:number}>('SELECT count(*)::int n FROM private.raw_cost_v2_activated_coordinates WHERE branch_id=$1 AND (warehouse_id IS NULL OR warehouse_id=$2) AND (raw_material_id IS NULL OR raw_material_id=$3)',[ids.branchA,ids.whA,rawStock])).rows[0].n;
  expect(engine==='approved'?activation>0:activation===0).toBe(true);
  const productBase=(await observer.query<{unit_name:string}>('SELECT unit_name FROM public.product_units WHERE product_id=$1 AND is_base',[stockProduct])).rows[0].unit_name;
  await observer.query('COMMIT');
  await a.query('BEGIN');const productPosted=await operation(a,ids.users.super_admin,"SELECT public.process_purchase($1,$2,$3,$4,21,0,0,21,0,'credit','completed',NULL,$5::jsonb) r",
   ['QA-PRODUCT-PURCHASE-'+randomUUID(),supplierCustomer,ids.branchA,ids.whA,JSON.stringify([{product_id:stockProduct,unit_name:productBase,quantity:3,unit_cost:7}])]);
  expect(productPosted,JSON.stringify(productPosted)).toMatchObject({success:true});productPurchase=productPosted.purchase_id!;await a.query('COMMIT');
  await a.query('BEGIN');const rawPosted=await operation(a,ids.users.super_admin,"SELECT public.process_purchase($1,$2,$3,$4,20,0,0,20,0,'credit','completed',NULL,$5::jsonb) r",
   ['QA-RAW-PURCHASE-'+randomUUID(),supplierCustomer,ids.branchA,ids.whA,JSON.stringify([{raw_material_id:rawStock,unit_name:'جم',quantity:2,unit_cost:10}])]);
  expect(rawPosted,JSON.stringify(rawPosted)).toMatchObject({success:true});rawPurchase=rawPosted.purchase_id!;await a.query('COMMIT');
  productLot=(await observer.query<{id:string}>('SELECT id FROM public.inventory_batches WHERE source_type=\'purchase\' AND source_id=$1 AND product_id=$2',[productPurchase,stockProduct])).rows[0].id;
  rawLot=(await observer.query<{id:string}>('SELECT id FROM public.raw_material_batches WHERE source_type=\'purchase\' AND source_id=$1 AND raw_material_id=$2',[rawPurchase,rawStock])).rows[0].id;
  // Actually close the prior synthetic probe shift under original inactive path.
  // A real later configured nominal start excludes seeded probe rows; no prior
  // timestamp is rewritten or fabricated.
  await a.query('BEGIN');expect(await operation(a,ids.users.cashier,"SELECT public.close_shift($1,0,'QA prior probe close') r",[ids.shiftA])).toMatchObject({success:true});await a.query('COMMIT');
 },180000);
 afterAll(async()=>{
  for(const db of [a,b,observer])if(db){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});}
  if(control){if(created)await control.query('DROP DATABASE "'+database+'" WITH (FORCE)');await control.end();}
 },30000);
 it('materializes selected original native product/raw purchase lots after actual final cutoff, no physical count',async()=>{
  // Actual bounded batch executor creates the immutable purchase evidence
  // before the later configured nominal cutoff. The isolated stage is enabled
  // only in this disposable DB; no receipt or historical seal is created.
  await observer.query("UPDATE public.branch_settings SET business_day_mode='fixed_time',business_day_start='00:00',business_day_end='23:59:59' WHERE branch_id=$1",[ids.branchA]);
  const batchDay=(await observer.query<{d:string}>("SELECT private.current_fixed_business_date($1,statement_timestamp())::text d",[ids.branchA])).rows[0].d;
  await observer.query("INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,$2::date::timestamp AT TIME ZONE 'Africa/Cairo') ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at",[ids.branchA,batchDay]);
  await observer.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0),($4,$5,$3,0)',[ids.branchA,org,batchDay,ids.branchB,otherOrg]);
  for(const fn of ['fiscal_stage_ready','fiscal_fresh_product_batch_ready','fiscal_fresh_raw_batch_ready','fiscal_fresh_mixed_batch_ready'])await observer.query('CREATE OR REPLACE FUNCTION private.'+fn+'(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$');
  batchOperation=randomUUID();
  await a.query('BEGIN');const batchPosted=await actor(a,ids.users.super_admin,"SELECT private.fiscal_execute_fresh_product_batch($1,$2,$3,$4,$5,NULL,$6,$7::jsonb,'credit') r",
   [batchOperation,ids.branchA,batchDay,supplierCustomer,ids.whA,'QA-SELECTED-BATCH-'+randomUUID(),JSON.stringify([{product_id:batchProductA,unit_id:batchUnitA,quantity:2,unit_cost:6},{product_id:batchProductB,unit_id:batchUnitB,quantity:3,unit_cost:8}])]);
  expect(batchPosted,JSON.stringify(batchPosted)).toMatchObject({success:true,replay:false,committed_revision:1});batchPurchase=batchPosted.purchase_id!;await a.query('COMMIT');
  batchLotA=(await observer.query<{id:string}>("SELECT id FROM public.inventory_batches WHERE source_type='purchase' AND source_id=$1 AND product_id=$2",[batchPurchase,batchProductA])).rows[0].id;
  batchLotB=(await observer.query<{id:string}>("SELECT id FROM public.inventory_batches WHERE source_type='purchase' AND source_id=$1 AND product_id=$2",[batchPurchase,batchProductB])).rows[0].id;
  expect(await rev()).toBe(1);
  rawBatchOperation=randomUUID();
  await a.query('BEGIN');const rawBatchPosted=await actor(a,ids.users.super_admin,"SELECT private.fiscal_execute_fresh_raw_batch($1,$2,$3,$4,$5,NULL,$6,$7::jsonb,'credit') r",
   [rawBatchOperation,ids.branchA,batchDay,supplierCustomer,ids.whA,'QA-SELECTED-RAW-BATCH-'+randomUUID(),JSON.stringify([{raw_material_id:rawBatchA,unit_id:rawMeasure,quantity:2,unit_cost:6},{raw_material_id:rawBatchB,unit_id:rawMeasure,quantity:3,unit_cost:8}])]);
  expect(rawBatchPosted,JSON.stringify(rawBatchPosted)).toMatchObject({success:true,replay:false,committed_revision:2});rawBatchPurchase=rawBatchPosted.purchase_id!;await a.query('COMMIT');
  rawBatchLotA=(await observer.query<{id:string}>("SELECT id FROM public.raw_material_batches WHERE source_type='purchase' AND source_id=$1 AND raw_material_id=$2",[rawBatchPurchase,rawBatchA])).rows[0].id;
  rawBatchLotB=(await observer.query<{id:string}>("SELECT id FROM public.raw_material_batches WHERE source_type='purchase' AND source_id=$1 AND raw_material_id=$2",[rawBatchPurchase,rawBatchB])).rows[0].id;
  expect(await rev()).toBe(2);
  mixedOperation=randomUUID();
  await a.query('BEGIN');const mixedPosted=await actor(a,ids.users.super_admin,"SELECT private.fiscal_execute_fresh_mixed_batch($1,$2,$3,$4,$5,NULL,$6,$7::jsonb,'credit') r",
   [mixedOperation,ids.branchA,batchDay,supplierCustomer,ids.whA,'QA-SELECTED-MIXED-'+randomUUID(),JSON.stringify([{product_id:mixedProduct,unit_id:mixedUnit,quantity:2,unit_cost:6},{raw_material_id:mixedRaw,unit_id:rawMeasure,quantity:3,unit_cost:10}])]);
  expect(mixedPosted,JSON.stringify(mixedPosted)).toMatchObject({success:true,replay:false,committed_revision:3});mixedPurchase=mixedPosted.purchase_id!;await a.query('COMMIT');
  mixedProductLot=(await observer.query<{id:string}>("SELECT id FROM public.inventory_batches WHERE source_type='purchase' AND source_id=$1 AND product_id=$2",[mixedPurchase,mixedProduct])).rows[0].id;
  mixedRawLot=(await observer.query<{id:string}>("SELECT id FROM public.raw_material_batches WHERE source_type='purchase' AND source_id=$1 AND raw_material_id=$2",[mixedPurchase,mixedRaw])).rows[0].id;
  expect(await rev()).toBe(3);
  // Configured actual nominal start after seed records, then a real cutoff.
  const times=(await observer.query<{start:Date;cutoff:Date}>("SELECT date_trunc('second',statement_timestamp()+interval '2 seconds') start,date_trunc('second',statement_timestamp()+interval '18 seconds') cutoff")).rows[0];
  await observer.query("UPDATE public.branch_settings SET business_day_mode='fixed_time',business_day_start=($2::timestamptz AT TIME ZONE 'Africa/Cairo')::time,business_day_end=($3::timestamptz AT TIME ZONE 'Africa/Cairo')::time WHERE branch_id=$1",[ids.branchA,times.start,times.cutoff]);
  await observer.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))+0.15)::float8)',[times.start]);
  const day=(await observer.query<{d:string}>('SELECT private.current_fixed_business_date($1,now())::text d',[ids.branchA])).rows[0].d;
  const next=(await observer.query<{d:string}>('SELECT ($1::date+1)::text d',[day])).rows[0].d;
  await observer.query('INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,$3) ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at',[ids.branchA,day,times.start]);
  expect(day).toBe(batchDay);expect(await rev()).toBe(3);
  expect((await observer.query<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[org,ids.branchA])).rows[0].d).toBe(day);
  for(const fn of ['fiscal_stage_ready','fiscal_shift_open_stage_ready','fiscal_sale_stage_ready','fiscal_shift_close_stage_ready','fiscal_manual_day_close_ready','fiscal_refund_stage_ready']){
   await observer.query('CREATE OR REPLACE FUNCTION private.'+fn+'(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$');
  }
  const request=randomUUID();
  await a.query('BEGIN');const denied=await actor(a,ids.users.super_admin,'SELECT private.fiscal_capture_prospective_boundary($1,$2,$3) r',[org,day,request]);
  expect(denied).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  const capture=await operation(a,ids.users.owner,'SELECT public.prepare_fiscal_period_capture($1,$2,$2,$3) r',[ids.branchA,day,request]);
  expect(capture,JSON.stringify(capture)).toMatchObject({success:true,period_start:day,through_date:day,pre_cutoff_capture:true,ready:false,receipt_created:false});const cap=capture.capture_reference!;expect(cap).toBeTruthy();await a.query('COMMIT');
  await observer.query('SELECT private.fiscal_assert_open_date($1,$2,$3)',[org,ids.branchA,day]); // no receipt: historical behavior
  await a.query('BEGIN');const opened=await open(a);expect(opened).toMatchObject({success:true});await a.query('COMMIT');
  const shift=opened.shift_id!;
  await a.query('BEGIN');const sold=await sale(a,shift);expect(sold,JSON.stringify(sold)).toMatchObject({success:true});await a.query('COMMIT');
  const oldSale=sold.sale_id!;
  await a.query('BEGIN');expect(await operation(a,ids.users.cashier,"SELECT public.close_shift($1,22,'QA prospective counted close') r",[shift])).toMatchObject({success:true,expected:20,actual:22,difference:2});await a.query('COMMIT');
  expect(await rev()).toBe(6);expect(await qty()).toBe(9);
  const pin=async(db:pg.Client)=>actor(db,ids.users.owner,'SELECT private.fiscal_materialize_prospective_final_day_pin($1,$2,$3) r',[org,cap,{[ids.branchA]:7}]);
  await observer.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))+0.15)::float8)',[times.cutoff]);
  await a.query('BEGIN');const close=await operation(a,ids.users.super_admin,'SELECT public.day_close($1,$2::date) r',[ids.branchA,day]);expect(close,JSON.stringify(close)).toMatchObject({success:true,already_closed:false});await a.query('COMMIT');
  expect(await rev()).toBe(7);expect((await observer.query('SELECT business_date::text d FROM public.business_day_state WHERE branch_id=$1',[ids.branchA])).rows[0].d).toBe(next);
  const materialize=async(db:pg.Client,productLots=[productLot],rawLots=[rawLot],who=ids.users.owner,revision=7)=>
   actor(db,who,'SELECT private.fiscal_materialize_selected_inventory_holding_manifest($1,$2,$3,$4,$5,$6) r',[org,cap,ids.branchA,{[ids.branchA]:revision},productLots,rawLots]);
  const count=async()=> (await observer.query<{n:number}>('SELECT count(*)::int n FROM private.fiscal_selected_inventory_holding_manifest WHERE capture_id=$1',[cap])).rows[0].n;
  await a.query('BEGIN');expect(await materialize(a)).toMatchObject({success:false,error:'FISCAL_SELECTED_INVENTORY_FINAL_PIN_REQUIRED'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await pin(a)).toMatchObject({success:true,new_pins:1,ready:false});await a.query('COMMIT');
  const state=async()=> (await observer.query(`SELECT
   (SELECT md5(to_jsonb(c)::text) FROM public.daily_closes c WHERE id=$1) closed,
   (SELECT to_jsonb(s) FROM public.sales s WHERE id=$2) final_sale,
   (SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY id)::text) FROM public.purchases p WHERE branch_id=$3) purchases,
   (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY id)::text) FROM public.inventory_ledger l WHERE branch_id=$3) ledger,
   (SELECT md5(jsonb_agg(to_jsonb(j) ORDER BY id)::text) FROM public.journal_entries j WHERE branch_id=$3) journals,
   (SELECT md5(jsonb_agg(to_jsonb(b) ORDER BY id)::text) FROM public.inventory_batches b WHERE branch_id=$3) product_lots,
   (SELECT md5(jsonb_agg(to_jsonb(b) ORDER BY id)::text) FROM public.raw_material_batches b WHERE branch_id=$3) raw_lots,
   (SELECT md5(jsonb_agg(to_jsonb(b) ORDER BY id)::text) FROM public.inventory_unit_batches b WHERE branch_id=$3) units,
   (SELECT md5(jsonb_agg(to_jsonb(b) ORDER BY source_kind,source_id)::text) FROM private.raw_approved_price_read_model b WHERE branch_id=$3) approved_prices`,[close.daily_close_id,oldSale,ids.branchA])).rows;
  const originals=await state();
  const preview=async(digest:string|null=null,choices:unknown={},who=ids.users.owner)=>actor(a,who,
   'SELECT private.fiscal_preview_bound_opening_plan($1,$2,$3,$4,$5) r',[org,cap,{[ids.branchA]:7},digest,choices]);
  await a.query('BEGIN');const beforeReview=await preview();expect(beforeReview).toMatchObject({success:true,ready:false,owner_confirmation_available:false,whole_holdings_assessed:false});await a.query('ROLLBACK');
  expect(beforeReview.source_digest).toBeTruthy();
  const proof=async(purchase:string,lot:string,kind:'product'|'raw')=>
   (await observer.query(`SELECT b.id lot_id,md5(to_jsonb(b)::text) lot_digest,l.id ledger_id,md5(to_jsonb(l)::text) ledger_digest,
    p.id purchase_id,md5(to_jsonb(p)::text) purchase_digest,i.id purchase_item_id,md5(to_jsonb(i)::text) purchase_item_digest,
    j.id journal_id,md5(to_jsonb(j)::text) journal_digest,(SELECT md5(jsonb_agg(to_jsonb(z) ORDER BY z.id)::text) FROM public.journal_entry_lines z WHERE z.journal_entry_id=j.id) journal_lines_digest
    FROM public.${kind==='product'?'inventory_batches':'raw_material_batches'} b JOIN public.purchases p ON p.id=b.source_id
    JOIN public.purchase_items i ON i.purchase_id=p.id JOIN public.inventory_ledger l ON l.reference_type='purchase' AND l.reference_id=p.id
    JOIN public.journal_entries j ON j.reference_type='purchase' AND j.reference_id=p.id WHERE b.id=$1 AND p.id=$2`,[lot,purchase])).rows[0];
  const productProof=await proof(productPurchase,productLot,'product'),rawProof=await proof(rawPurchase,rawLot,'raw');
  const price=(await observer.query('SELECT source_kind,source_id,md5(to_jsonb(p)::text) source_digest FROM private.raw_approved_price_read_model p WHERE source_kind=\'inventory_ledger\' AND source_id=$1',[String(rawProof.ledger_id)])).rows[0];
  expect(price).toBeTruthy();
  await a.query('BEGIN');expect(await materialize(a,[productLot],[rawLot],ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_SELECTED_INVENTORY_OWNER_REQUIRED'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await materialize(a,[productLot],[rawLot],ids.users.owner,6)).toMatchObject({success:false,error:'FISCAL_SELECTED_INVENTORY_STALE'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await materialize(a,[productLot],[randomUUID()])).toMatchObject({success:false,error:'FISCAL_SELECTED_RAW_LOT_SOURCE_UNKNOWN'});await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query('UPDATE public.inventory_batches SET quantity=quantity-1 WHERE id=$1',[productLot]);expect(await materialize(a)).toMatchObject({success:false,error:'FISCAL_SELECTED_INVENTORY_QUANTITY_OR_COST_UNKNOWN'});await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query("UPDATE private.raw_approved_price_read_model SET unit_cost=11 WHERE source_kind='inventory_ledger' AND source_id=$1",[String(rawProof.ledger_id)]);
  expect(await materialize(a)).toMatchObject({success:false,error:'FISCAL_SELECTED_RAW_APPROVED_PURCHASE_PRICE_UNKNOWN'});await a.query('ROLLBACK');
  expect(await count()).toBe(0);expect(await state()).toEqual(originals);
  const expectedSource=(x:typeof productProof)=>({lot_id:x.lot_id,lot_digest:x.lot_digest,ledger_id:Number(x.ledger_id),ledger_digest:x.ledger_digest,
   purchase_id:x.purchase_id,purchase_digest:x.purchase_digest,purchase_item_id:x.purchase_item_id,purchase_item_digest:x.purchase_item_digest,journal_id:x.journal_id,journal_digest:x.journal_digest,journal_lines_digest:x.journal_lines_digest});
  await a.query('BEGIN');const tentative=await materialize(a);
  expect(tentative,JSON.stringify({tentative,productProof,rawProof})).toMatchObject({success:true,ready:false,historically_certified:false,selected_only:true,new_sources:2,
   sources:[
    {...expectedSource(productProof),kind:'product',item_id:stockProduct,warehouse_id:ids.whA,recorded_unit_cost:7,recorded_selected_quantity:3,recorded_selected_value:21,operational_quantity_observed:3,approved_purchase_price_source:null,physical_count_verified:false,physical_count_quantity:null,cutoff_pin_id:close.daily_close_id,cutoff_pin_digest:originals[0].closed},
    {...expectedSource(rawProof),kind:'raw',item_id:rawStock,warehouse_id:ids.whA,unit_id:rawMeasure,recorded_unit_cost:10,recorded_selected_quantity:2,recorded_selected_value:20,operational_quantity_observed:2,approved_purchase_price_source:{...price,parent_purchase_id:rawPurchase,approved_recorded_unit_cost:10},physical_count_verified:false,physical_count_quantity:null,cutoff_pin_id:close.daily_close_id,cutoff_pin_digest:originals[0].closed}],
   whole_holdings_assessed:false,opening_assessments_created:false,receipt_created:false,operational_holdings_changed:false});
  expect(await count()).toBe(0);await a.query('ROLLBACK');expect(await count()).toBe(0);
  await a.query('BEGIN');expect(await materialize(a)).toEqual(tentative);await a.query('COMMIT');expect(await count()).toBe(2);
  await a.query('BEGIN');expect(await materialize(a)).toMatchObject({success:true,new_sources:0});await a.query('COMMIT');expect(await count()).toBe(2);
  await a.query('BEGIN');await expect(a.query("UPDATE private.fiscal_selected_inventory_holding_manifest SET source_manifest='{}' WHERE capture_id=$1",[cap])).rejects.toThrow();await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query("UPDATE public.inventory_ledger SET unit_cost=unit_cost+1 WHERE reference_type='purchase' AND reference_id=$1 AND product_id=$2",[batchPurchase,batchProductB]);
  expect(await materialize(a,[batchLotA],[])).toMatchObject({success:false,error:'FISCAL_SELECTED_BATCH_STOCK_UNKNOWN'});await a.query('ROLLBACK');
  expect(await state()).toEqual(originals);
  await a.query('BEGIN');const batchManifest=await materialize(a,[batchLotA,batchLotB],[]);
  expect(batchManifest,JSON.stringify(batchManifest)).toMatchObject({success:true,ready:false,selected_only:true,new_sources:2,whole_holdings_assessed:false,receipt_created:false,sources:expect.arrayContaining([
   expect.objectContaining({kind:'product',lot_id:batchLotA,item_id:batchProductA,recorded_selected_quantity:2,recorded_selected_value:12,physical_count_verified:false,batch_purchase_receipt:expect.objectContaining({success:true,operation_id:batchOperation,invoice_total:36,item_count:2,payment_method:'credit',recorded_purchase_proof_only:true,physical_count_verified:false})}),
   expect.objectContaining({kind:'product',lot_id:batchLotB,item_id:batchProductB,recorded_selected_quantity:3,recorded_selected_value:24,physical_count_verified:false,batch_purchase_receipt:expect.objectContaining({operation_id:batchOperation,invoice_total:36})})
  ])});await a.query('COMMIT');expect(await count()).toBe(4);expect(await state()).toEqual(originals);
  await a.query('BEGIN');
  await a.query("UPDATE public.inventory_ledger SET unit_cost=unit_cost+1 WHERE reference_type='purchase' AND reference_id=$1 AND raw_material_id=$2",[rawBatchPurchase,rawBatchB]);
  expect(await materialize(a,[],[rawBatchLotA])).toMatchObject({success:false,error:'FISCAL_SELECTED_RAW_BATCH_STOCK_UNKNOWN'});await a.query('ROLLBACK');
  await a.query('BEGIN');const rawBatchManifest=await materialize(a,[],[rawBatchLotA,rawBatchLotB]);
  expect(rawBatchManifest,JSON.stringify(rawBatchManifest)).toMatchObject({success:true,ready:false,selected_only:true,new_sources:2,whole_holdings_assessed:false,receipt_created:false,sources:expect.arrayContaining([
   expect.objectContaining({kind:'raw',lot_id:rawBatchLotA,item_id:rawBatchA,recorded_selected_quantity:2,recorded_selected_value:12,physical_count_verified:false,batch_purchase_receipt:expect.objectContaining({success:true,operation_id:rawBatchOperation,invoice_total:36,item_count:2,payment_method:'credit',recorded_purchase_proof_only:true,physical_count_verified:false}),approved_purchase_price_source:expect.objectContaining({approved_recorded_unit_cost:6})}),
   expect.objectContaining({kind:'raw',lot_id:rawBatchLotB,item_id:rawBatchB,recorded_selected_quantity:3,recorded_selected_value:24,physical_count_verified:false,batch_purchase_receipt:expect.objectContaining({operation_id:rawBatchOperation,invoice_total:36}),approved_purchase_price_source:expect.objectContaining({approved_recorded_unit_cost:8})})
  ])});await a.query('COMMIT');expect(await count()).toBe(6);expect(await state()).toEqual(originals);
  await a.query('BEGIN');
  await a.query("UPDATE public.inventory_ledger SET unit_cost=unit_cost+1 WHERE reference_type='purchase' AND reference_id=$1 AND raw_material_id=$2",[mixedPurchase,mixedRaw]);
  expect(await materialize(a,[mixedProductLot],[])).toMatchObject({success:false,error:'FISCAL_SELECTED_RAW_BATCH_STOCK_UNKNOWN'});await a.query('ROLLBACK');
  await a.query('BEGIN');const mixedManifest=await materialize(a,[mixedProductLot],[mixedRawLot]);
  expect(mixedManifest,JSON.stringify(mixedManifest)).toMatchObject({success:true,ready:false,selected_only:true,new_sources:2,whole_holdings_assessed:false,receipt_created:false,sources:expect.arrayContaining([
   expect.objectContaining({kind:'product',lot_id:mixedProductLot,item_id:mixedProduct,recorded_selected_quantity:2,recorded_selected_value:12,physical_count_verified:false,batch_purchase_receipt:expect.objectContaining({success:true,operation_id:mixedOperation,invoice_total:42,selected_category_total:12,mixed_purchase:true,item_count:2,payment_method:'credit',recorded_purchase_proof_only:true,physical_count_verified:false})}),
   expect.objectContaining({kind:'raw',lot_id:mixedRawLot,item_id:mixedRaw,recorded_selected_quantity:3,recorded_selected_value:30,physical_count_verified:false,batch_purchase_receipt:expect.objectContaining({operation_id:mixedOperation,invoice_total:42,selected_category_total:30,mixed_purchase:true}),approved_purchase_price_source:expect.objectContaining({approved_recorded_unit_cost:10})})
  ])});await a.query('COMMIT');expect(await count()).toBe(8);expect(await state()).toEqual(originals);
  await a.query('BEGIN');
  const obligation=await actor(a,ids.users.owner,'SELECT private.fiscal_materialize_selected_obligation_manifest($1,$2,$3,$4,$5,$6) r',
    [org,cap,ids.branchA,{[ids.branchA]:7},[],[productPurchase,rawPurchase,batchPurchase,rawBatchPurchase,mixedPurchase]]);
  expect(obligation,JSON.stringify(obligation)).toMatchObject({success:true,new_sources:5,selected_only:true});
  await a.query('COMMIT');
  await a.query('BEGIN');
  expect(await preview(beforeReview.source_digest!)).toMatchObject({success:false,error:'FISCAL_OPENING_PLAN_SOURCE_CHANGED'});
  const review=await preview();expect(review,JSON.stringify(review)).toMatchObject({success:true,ready:false,owner_confirmation_available:false,
   whole_holdings_assessed:false,physical_cash_verified:false,bank_settlement_verified:false,card_merchant_verified:false,all_obligations_assessed:false,
   source_packet:{[ids.branchA]:{daily_close_id:close.daily_close_id,daily_close_digest:originals[0].closed,
    selected_inventory:expect.arrayContaining([expect.objectContaining({kind:'product',lot_id:productLot}),expect.objectContaining({kind:'raw',lot_id:rawLot}),expect.objectContaining({kind:'product',lot_id:batchLotA}),expect.objectContaining({kind:'product',lot_id:batchLotB}),expect.objectContaining({kind:'raw',lot_id:rawBatchLotA}),expect.objectContaining({kind:'raw',lot_id:rawBatchLotB}),expect.objectContaining({kind:'product',lot_id:mixedProductLot}),expect.objectContaining({kind:'raw',lot_id:mixedRawLot})]),selected_obligations:expect.arrayContaining([
     {kind:'supplier_credit',source_id:productPurchase,digest:expect.any(String),evidence:expect.objectContaining({known_selected_due:21})},
     {kind:'supplier_credit',source_id:rawPurchase,digest:expect.any(String),evidence:expect.objectContaining({known_selected_due:20})},
     {kind:'supplier_credit',source_id:batchPurchase,digest:expect.any(String),evidence:expect.objectContaining({known_selected_due:36})},
     {kind:'supplier_credit',source_id:rawBatchPurchase,digest:expect.any(String),evidence:expect.objectContaining({known_selected_due:36})},
     {kind:'supplier_credit',source_id:mixedPurchase,digest:expect.any(String),evidence:expect.objectContaining({known_selected_due:42})}])}},
   proposals:{[ids.branchA]:{stock:{historical_amount:null,known_evidence_protected:true,whole_category_assessed:false,applied:false},supplier_payable:{known_evidence_protected:true},bank:{historical_amount:null,known_evidence_protected:false}}}});
  const carry={mode:'carry_known',reason:'Preserve source exactly'};
  const zero={mode:'default_zero_unverified',amount:0,reason:'Unknown new reporting opening only'};
  const revise={mode:'owner_adjusted',amount:12,reason:'Owner pending review'};
  const choices={[ids.branchA]:{stock:carry,supplier_payable:carry,bank:zero}};
  expect(await preview(review.source_digest!,choices)).toMatchObject({success:true,ready:false,opening_applied:false,proposals:{[ids.branchA]:{stock:{proposal:carry},supplier_payable:{proposal:carry},bank:{proposal:zero,historical_amount:null,applied:false}}}});
  expect(await preview(review.source_digest!,{[ids.branchA]:{bank:revise}})).toMatchObject({success:true,ready:false,opening_applied:false});
  expect(await preview(review.source_digest!,{[ids.branchA]:{stock:zero}})).toMatchObject({success:false,error:'FISCAL_OPENING_PLAN_CHOICE_CONFLICT',category:'stock'});
  expect(await preview(review.source_digest!,{[ids.branchA]:{supplier_payable:revise}})).toMatchObject({success:false,error:'FISCAL_OPENING_PLAN_CHOICE_CONFLICT',category:'supplier_payable'});
  expect(await preview(review.source_digest!,{[ids.branchA]:{cash:zero}})).toMatchObject({success:false,error:'FISCAL_OPENING_PLAN_CHOICE_CONFLICT',category:'cash'});
  const counted={mode:'owner_cash_count_candidate',amount:0,opening_date:next,reason:'Owner count candidate, before the first movement'};
  const cardStatement={mode:'owner_external_statement_candidate',amount:10,opening_date:next,reason:'Owner statement reference'};
  const ownerObservations={[ids.branchA]:{stock:carry,supplier_payable:carry,cash:counted,card:cardStatement}};
  expect(await preview(review.source_digest!,ownerObservations)).toMatchObject({success:true,ready:false,opening_applied:false,physical_cash_verified:false,card_merchant_verified:false,proposals:{[ids.branchA]:{
   cash:{historical_amount:null,proposal:counted,known_evidence_protected:true,known_evidence_preserved:true,owner_observation_verified:false,applied:false},
   card:{proposal:cardStatement,known_evidence_protected:true,known_evidence_preserved:true,applied:false},
   stock:{proposal:carry,applied:false},supplier_payable:{proposal:carry,applied:false}
  }}});
  expect(await preview(review.source_digest!,{[ids.branchA]:{card:{...cardStatement,amount:0}}})).toMatchObject({success:false,error:'FISCAL_OPENING_PLAN_CHOICE_CONFLICT',category:'card'});
  expect(await preview(review.source_digest!,{[ids.branchA]:{cash:{...counted,opening_date:day}}})).toMatchObject({success:false,error:'FISCAL_OPENING_PLAN_CHOICE_CONFLICT',category:'cash'});
  expect(await preview(review.source_digest!,{[ids.branchA]:{stock:counted}})).toMatchObject({success:false,error:'FISCAL_OPENING_PLAN_CHOICE_CONFLICT',category:'stock'});

  expect(await preview(null,choices)).toMatchObject({success:false,error:'FISCAL_OPENING_PLAN_SOURCE_CHANGED'});
  expect(await preview(null,{},ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  await a.query('ROLLBACK');
  // Actual authenticated facade resolves capture and revision server-side.
  await a.query('BEGIN');
  const transported=await operation(a,ids.users.owner,'SELECT public.preview_fiscal_owner_opening($1,$2,$3,$4) r',[ids.branchA,day,null,{}]);
  expect(transported).toMatchObject({success:true,ready:false,source_digest:review.source_digest,owner_confirmation_available:false,proposals:{[ids.branchA]:{stock:{known_evidence_protected:true},supplier_payable:{known_evidence_protected:true}}}});
  expect(transported).not.toHaveProperty('source_packet');await a.query('ROLLBACK');
  await a.query('BEGIN');
  expect(await operation(a,ids.users.owner,'SELECT public.preview_fiscal_owner_opening($1,$2,$3,$4) r',[ids.branchA,day,review.source_digest,choices])).toMatchObject({success:true,opening_applied:false,receipt_created:false});
  await a.query('ROLLBACK');
  await a.query('BEGIN');
  const observed=await operation(a,ids.users.owner,'SELECT public.preview_fiscal_owner_opening($1,$2,$3,$4) r',[ids.branchA,day,review.source_digest,ownerObservations]);
  const changed=await operation(a,ids.users.owner,'SELECT public.preview_fiscal_owner_opening($1,$2,$3,$4) r',[ids.branchA,day,review.source_digest,{[ids.branchA]:{...ownerObservations[ids.branchA],cash:{...counted,amount:25}}}]);
  expect(observed).toMatchObject({success:true,proposal_digest:expect.any(String),opening_applied:false,receipt_created:false});
  expect(changed).toMatchObject({success:true,proposal_digest:expect.any(String),opening_applied:false,receipt_created:false});
  expect((observed as Result&{proposal_digest:string}).proposal_digest).not.toBe((changed as Result&{proposal_digest:string}).proposal_digest);
  expect(observed).not.toHaveProperty('source_packet');
  await a.query('ROLLBACK');
  await a.query('BEGIN');
  expect(await operation(a,ids.users.owner,'SELECT public.preview_fiscal_owner_opening($1,$2,$3,$4) r',[ids.branchA,day,beforeReview.source_digest,choices])).toMatchObject({success:false,error:'FISCAL_OPENING_PLAN_SOURCE_CHANGED'});
  await a.query('ROLLBACK');
  await a.query('BEGIN');
  expect(await operation(a,ids.users.super_admin,'SELECT public.preview_fiscal_owner_opening($1,$2,$3,$4) r',[ids.branchA,day,null,{}])).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  await a.query('ROLLBACK');
  await a.query('BEGIN');
  expect(await operation(a,ids.users.owner,'SELECT public.preview_fiscal_owner_opening($1,$2,$3,$4) r',[ids.branchB,day,null,{}])).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  await a.query('ROLLBACK');
  await a.query('BEGIN');
  await a.query('UPDATE public.branches SET is_active=false WHERE id=$1',[ids.branchA]);
  expect(await operation(a,ids.users.owner,'SELECT public.preview_fiscal_owner_opening($1,$2,$3,$4) r',[ids.branchA,day,review.source_digest,choices])).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  await a.query('ROLLBACK');
  expect((await observer.query("SELECT has_function_privilege('anon','public.preview_fiscal_owner_opening(uuid,date,text,jsonb)','EXECUTE') AS anon,has_function_privilege('authenticated','public.preview_fiscal_owner_opening(uuid,date,text,jsonb)','EXECUTE') AS authenticated")).rows[0]).toEqual({anon:false,authenticated:true});
  expect(await state()).toEqual(originals);expect(await qty()).toBe(9);expect(await rev()).toBe(7);expect(await receipts()).toBe(0);
  expect((await observer.query('SELECT count(*)::int n FROM private.fiscal_prospective_opening_evidence WHERE capture_id=$1',[cap])).rows[0].n).toBe(0);
  expect((await observer.query('SELECT sealed_through FROM private.fiscal_period_registry WHERE branch_id=$1',[ids.branchA])).rows[0].sealed_through).toBeNull();
  expect((await observer.query('SELECT private.fiscal_prospective_ready($1) ready',[org])).rows[0].ready).toBe(false);
  // The actual owner transport discovers every candidate itself and calls
  // the canonical selected proof routines; no supplied source IDs or raw
  // evidence are returned. Run the bounded materialization in rollback-only QA.
  const planRequest=randomUUID();
  await a.query('BEGIN');
  try{
   const denied=await operation(a,ids.users.super_admin,'SELECT public.advance_fiscal_owner_source_plan($1,$2,$3,3) r',[ids.branchA,day,planRequest]);
   expect(denied).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  }finally{await a.query('ROLLBACK');}
  await a.query('BEGIN');
  try{
   type ScanResult=Result&{scan_complete?:boolean;candidate_count?:number;processed?:number;verified_selected_sources?:number;unresolved_sources?:number;coverage_available?:boolean};
   let result:ScanResult={success:false};
   let previous=0;
   for(let batch=0;batch<100;batch++){
    result=await operation(a,ids.users.owner,'SELECT public.advance_fiscal_owner_source_plan($1,$2,$3,3) r',[ids.branchA,day,planRequest]) as ScanResult;
    expect(result,JSON.stringify(result)).toMatchObject({success:true,ready:false,whole_holdings_assessed:false,opening_applied:false,receipt_created:false});
    expect(result.processed).toBeGreaterThanOrEqual(previous);expect((result.processed??0)-previous).toBeLessThanOrEqual(3);
    expect(result).not.toHaveProperty('sources');expect(result).not.toHaveProperty('source_packet');
    previous=result.processed??0;if(result.scan_complete)break;
   }
   expect(result,JSON.stringify(result)).toMatchObject({success:true,scan_complete:true,coverage_available:true});
   expect(result.processed).toBe(result.candidate_count);expect(result.verified_selected_sources).toBeGreaterThanOrEqual(4);
   expect((result.verified_selected_sources??0)+(result.unresolved_sources??0)).toBe(result.processed);
   const replay=await operation(a,ids.users.owner,'SELECT public.advance_fiscal_owner_source_plan($1,$2,$3,3) r',[ids.branchA,day,planRequest]);
   expect(replay).toEqual(result);
   const reviewed=await operation(a,ids.users.owner,'SELECT public.preview_fiscal_owner_period_opening($1,$2,$2,NULL,$3) r',[ids.branchA,day,{}]);
   expect(reviewed,JSON.stringify(reviewed)).toMatchObject({success:true,ready:false,coverage_available:true,selected_start_bound:true,requested_period_start:day,historical_range_certified:false,opening_applied:false,receipt_created:false});
   const checked=await operation(a,ids.users.owner,'SELECT public.preview_fiscal_owner_period_opening($1,$2,$2,$3,$4) r',[ids.branchA,day,reviewed.source_digest,ownerObservations]);
   expect(checked,JSON.stringify(checked)).toMatchObject({success:true,ready:false,source_digest:reviewed.source_digest,proposal_digest:expect.stringMatching(/^[0-9a-f]{32}$/),owner_confirmation_available:false,opening_applied:false,receipt_created:false});
   const saveReview='SELECT public.save_fiscal_owner_period_review($1,$2,$2,$3,$4,$5,$6) r',getReview='SELECT public.get_fiscal_owner_period_review($1,$2,$2,$3) r';
   const requestId=randomUUID(),args=[ids.branchA,day,reviewed.source_digest,checked.proposal_digest,ownerObservations,requestId];
   expect(await operation(a,ids.users.owner,getReview,[ids.branchA,day,reviewed.source_digest])).toMatchObject({success:true,available:false,ready:false});
   expect(await operation(a,ids.users.super_admin,saveReview,args)).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
   const savedReview=await operation(a,ids.users.owner,saveReview,args);
   expect(savedReview,JSON.stringify(savedReview)).toMatchObject({success:true,available:true,review_reference:expect.any(String),source_digest:reviewed.source_digest,proposal_digest:checked.proposal_digest,choice_count:4,coverage_rechecked:true,current_review_bound:true,ready:false,owner_confirmation_available:false,whole_holdings_assessed:false,opening_applied:false,receipt_created:false,replay:false});
   expect(await operation(a,ids.users.owner,saveReview,args)).toMatchObject({success:true,review_reference:savedReview.review_reference,replay:true});
   expect(await operation(a,ids.users.owner,saveReview,[...args.slice(0,5),randomUUID()])).toMatchObject({success:true,review_reference:savedReview.review_reference,replay:true});
   expect(await operation(a,ids.users.owner,getReview,[ids.branchA,day,reviewed.source_digest])).toMatchObject({success:true,available:true,review_reference:savedReview.review_reference,choices:ownerObservations,opening_applied:false,receipt_created:false});
   expect(await operation(a,ids.users.owner,getReview,[ids.branchA,day,'0'.repeat(32)])).toMatchObject({success:false,error:'FISCAL_OWNER_REVIEW_SOURCE_CHANGED'});
   expect(await operation(a,ids.users.owner,saveReview,[ids.branchA,day,reviewed.source_digest,'0'.repeat(32),ownerObservations,randomUUID()])).toMatchObject({success:false,error:'FISCAL_OWNER_REVIEW_SOURCE_CHANGED'});
   expect(JSON.stringify(savedReview)).not.toContain(stockProduct);expect(JSON.stringify(savedReview)).not.toContain(rawStock);
   const prepareEvidence='SELECT public.prepare_fiscal_owner_holdings_evidence($1,$2,$3,$4,$5) r',pageEvidence='SELECT public.get_fiscal_owner_holdings_evidence_page($1,$2,$3,$4,$5,$6,$7) r',saveEvidence='SELECT public.save_fiscal_owner_holdings_evidence($1,$2,$3,$4,$5) r';
   const evidenceArgs=[ids.branchA,'selected_period_review',savedReview.review_reference,reviewed.source_digest,randomUUID()];
   expect(await operation(a,ids.users.super_admin,prepareEvidence,evidenceArgs)).toMatchObject({success:false,error:'FISCAL_HOLDINGS_OWNER_REQUIRED'});
   const evidence=await operation(a,ids.users.owner,prepareEvidence,evidenceArgs) as Result&{scope_reference?:string;scope_digest?:string};
   expect(evidence,JSON.stringify(evidence)).toMatchObject({success:true,source_class:'selected_period_review',period_start:day,through_date:day,opening_date:next,record_counts_not_balances:true,known_obligations_preserved:true,owner_documents_verified:false,whole_holdings_assessed:false,opening_applied:false,receipt_created:false});
   const warehousePage=await operation(a,ids.users.owner,pageEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,ids.branchA,'warehouse',0,25]) as Result&{rows?:Array<{key:string;record_count:number;scope_valid:boolean}>};
   expect(warehousePage,JSON.stringify(warehousePage)).toMatchObject({success:true,current_source_rechecked:false,rows:expect.arrayContaining([expect.objectContaining({kind:'warehouse',branch_id:ids.branchA,scope_valid:true,verified:false})])});
   expect(warehousePage.rows?.some(x=>x.scope_valid&&x.record_count>0)).toBe(true);
   expect(JSON.stringify(warehousePage)).not.toContain(ids.whA);expect(JSON.stringify(warehousePage)).not.toContain(stockProduct);expect(JSON.stringify(warehousePage)).not.toContain(rawStock);
   const warehouseKey=warehousePage.rows?.find(x=>x.scope_valid&&x.record_count>0)?.key;
   expect(warehouseKey).toBeTruthy();
   const candidate=await operation(a,ids.users.owner,saveEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,randomUUID(),{[warehouseKey!]:{mode:'unavailable'}}]);
   expect(candidate,JSON.stringify(candidate)).toMatchObject({success:true,saved_document_candidates:0,saved_unavailable:1,current_source_rechecked:true,known_obligations_preserved:true,owner_documents_verified:false,opening_applied:false,receipt_created:false});
   const treasuryPage=await operation(a,ids.users.owner,pageEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,ids.branchA,'treasury',0,25]) as Result&{rows?:Array<{key:string;scope_valid:boolean;document_type:string;candidate:unknown}>};
   const cashKey=treasuryPage.rows?.find(x=>x.scope_valid&&x.document_type==='cash_count')?.key;
   expect(cashKey).toBeTruthy();expect(treasuryPage.rows?.find(x=>x.key===cashKey)?.candidate).toBeNull();
   const cashEvidence=(amount:string,currency='EGP')=>({[cashKey!]:{mode:'document_candidate',document_date:day,reference:'QA physical cash count reference',document_amount:amount,document_currency:currency}});
   const cashRequest=randomUUID();
   expect(await operation(a,ids.users.super_admin,saveEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,cashRequest,cashEvidence('0')])).toMatchObject({success:false,error:'FISCAL_HOLDINGS_SCOPE_UNKNOWN'});
   expect(await operation(a,ids.users.owner,saveEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,randomUUID(),cashEvidence('-1')])).toMatchObject({success:false,error:'FISCAL_HOLDINGS_DOCUMENT_AMOUNT_INVALID'});
   expect(await operation(a,ids.users.owner,saveEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,randomUUID(),cashEvidence('1.999')])).toMatchObject({success:false,error:'FISCAL_HOLDINGS_CANDIDATE_INVALID'});
   expect(await operation(a,ids.users.owner,saveEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,randomUUID(),{[warehouseKey!]:{mode:'document_candidate',document_date:day,reference:'QA unsupported monetary warehouse document',document_amount:'0',document_currency:'EGP'}}])).toMatchObject({success:false,error:'FISCAL_HOLDINGS_CANDIDATE_INVALID'});
   const cashSaved=await operation(a,ids.users.owner,saveEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,cashRequest,cashEvidence('0.00')]);
   expect(cashSaved,JSON.stringify(cashSaved)).toMatchObject({success:true,saved_document_candidates:1,saved_unavailable:0,known_obligations_preserved:true,owner_documents_verified:false,opening_applied:false,receipt_created:false});
   expect(await operation(a,ids.users.owner,saveEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,cashRequest,cashEvidence('0')])).toEqual(cashSaved);
   expect(await operation(a,ids.users.owner,saveEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,cashRequest,cashEvidence('1')])).toMatchObject({success:false,error:'FISCAL_REQUEST_CONFLICT'});
   const cashReopened=await operation(a,ids.users.owner,pageEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,ids.branchA,'treasury',0,25]);
   expect(cashReopened).toMatchObject({success:true,owner_documents_verified:false,opening_applied:false,receipt_created:false,rows:expect.arrayContaining([expect.objectContaining({key:cashKey,candidate:{mode:'document_candidate',document_date:day,reference:'QA physical cash count reference',document_amount:'0',document_currency:'EGP',amount_status:'owner_document_candidate',document_date_class:'boundary_dated_candidate',verified:false}})])});
   const bankKey=treasuryPage.rows?.find(x=>x.scope_valid&&x.document_type==='bank_statement')?.key;
   expect(bankKey).toBeTruthy();
   const bankEvidence={[bankKey!]:{mode:'document_candidate',document_date:day,reference:'QA bank statement reference',document_amount:'-5.20',document_currency:'EGP'}};
   expect(await operation(a,ids.users.owner,saveEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,randomUUID(),bankEvidence])).toMatchObject({success:true,saved_document_candidates:1,owner_documents_verified:false,opening_applied:false,receipt_created:false});
   expect(await operation(a,ids.users.owner,pageEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,ids.branchA,'treasury',0,25])).toMatchObject({success:true,rows:expect.arrayContaining([expect.objectContaining({key:bankKey,candidate:expect.objectContaining({document_amount:'-5.2',document_currency:'EGP',amount_status:'owner_document_candidate',verified:false})})])});
   const atomic='SELECT public.prepare_fiscal_owner_atomic_dry_run($1,$2,$3,$4) r',atomicArgs=[ids.branchA,evidence.scope_reference,evidence.scope_digest,randomUUID()];
   const atomicResult=await operation(a,ids.users.owner,atomic,atomicArgs);
   expect(atomicResult,JSON.stringify(atomicResult)).toMatchObject({success:true,source_class:'selected_period_review',owner_document_candidates:2,owner_reporting_document_choices_bound:0,owner_reporting_zero_choices_bound:0,
    known_obligations_preserved:true,whole_holdings_assessed:false,registry_revision_scope_complete:true,writer_fence_complete:false,archive_complete:false,ready:false,opening_applied:false,receipt_created:false,replay:false});
   expect(await operation(a,ids.users.owner,atomic,atomicArgs)).toEqual({...atomicResult,replay:true});
   expect(await operation(a,ids.users.super_admin,atomic,atomicArgs)).toMatchObject({success:false,error:'FISCAL_HOLDINGS_SCOPE_UNKNOWN'});
   expect((await a.query("SELECT has_table_privilege('authenticated','private.fiscal_selected_period_owner_review','SELECT') accessible")).rows[0].accessible).toBe(false);
   await a.query('SAVEPOINT owner_review_immutable');try{
    await expect(a.query("UPDATE private.fiscal_selected_period_owner_review SET choices='{}' WHERE id=$1",[savedReview.review_reference])).rejects.toThrow();
   }finally{await a.query('ROLLBACK TO SAVEPOINT owner_review_immutable');await a.query('RELEASE SAVEPOINT owner_review_immutable');}
  }finally{await a.query('ROLLBACK');}
  expect(await state()).toEqual(originals);expect(await rev()).toBe(7);expect(await receipts()).toBe(0);
  await a.query('BEGIN');
  const coverage=await actor(a,ids.users.owner,'SELECT private.fiscal_materialize_whole_scope_coverage($1,$2,$3,$4,$5,NULL) r',[org,day,randomUUID(),cap,{[ids.branchA]:7}]) as Result&{coverage_id?:string;coverage_digest?:string};
  expect(coverage,JSON.stringify(coverage)).toMatchObject({success:true,coverage_id:expect.any(String),coverage_digest:expect.any(String)});
  const terminal=(await a.query<{report_snapshot:{window_start:string;window_end:string}}>('SELECT report_snapshot FROM public.daily_closes WHERE id=$1',[close.daily_close_id])).rows[0].report_snapshot;
  await a.query(`INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings,coverage_id,coverage_digest)
   VALUES($1,$2,$3,$4,$5,$6,$7,'{}','{}',$8,$9)`,[org,cap,randomUUID(),ids.users.owner,day,{[ids.branchA]:7},
   {[ids.branchA]:{daily_close_id:close.daily_close_id,digest:originals[0].closed,window_start:terminal.window_start,window_end:terminal.window_end,confirmed_new_start:next}},coverage.coverage_id,coverage.coverage_digest]);
  const apArchive=(date:string)=>actor(a,ids.users.owner,"SELECT public.get_fiscal_obligation_report($1,$2,'ap') r",[ids.branchA,date]);
  expect(await apArchive(day)).toMatchObject({success:true,period_side:'old',complete:false,accounts:{ap:{selected_documents:5,known_selected_documents:5,known_selected_old_due:155,full_ending_due:null,whole_scope_certified:false}}});
  expect(await apArchive(next)).toMatchObject({success:true,period_side:'new',complete:false,accounts:{ap:{selected_documents:5,known_selected_documents:5,known_selected_old_due:155,known_selected_new_due:null,full_ending_due:null}}});
  const inv=(date:string,type:string,item:string)=>actor(a,ids.users.owner,"SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'inventory',NULL,$3,$4,$5) r",[ids.branchA,date,type,item,ids.whA]);
  expect(await inv(day,'product',stockProduct)).toMatchObject({success:true,mode:'inventory',period_side:'old',complete:false,physical_count_verified:false,
   candidate_lots:1,known_selected_lots:1,known_old_quantity:3,known_old_value:21,full_quantity:null,full_value:null});
  expect(await inv(day,'product',batchProductA)).toMatchObject({success:true,period_side:'old',known_selected_lots:1,known_old_quantity:2,known_old_value:12,physical_count_verified:false,complete:false,full_quantity:null});
  expect(await inv(day,'product',batchProductB)).toMatchObject({success:true,period_side:'old',known_selected_lots:1,known_old_quantity:3,known_old_value:24,physical_count_verified:false,complete:false,full_quantity:null});
  expect(await inv(day,'raw_material',rawStock)).toMatchObject({success:true,period_side:'old',known_selected_lots:1,known_old_quantity:2,known_old_value:20,physical_count_verified:false});
  expect(await inv(day,'raw_material',rawBatchA)).toMatchObject({success:true,period_side:'old',known_selected_lots:1,known_old_quantity:2,known_old_value:12,physical_count_verified:false,complete:false,full_quantity:null});
  expect(await inv(day,'raw_material',rawBatchB)).toMatchObject({success:true,period_side:'old',known_selected_lots:1,known_old_quantity:3,known_old_value:24,physical_count_verified:false,complete:false,full_quantity:null});
  expect(await inv(day,'product',mixedProduct)).toMatchObject({success:true,period_side:'old',known_selected_lots:1,known_old_quantity:2,known_old_value:12,physical_count_verified:false,complete:false,full_quantity:null});
  expect(await inv(day,'raw_material',mixedRaw)).toMatchObject({success:true,period_side:'old',known_selected_lots:1,known_old_quantity:3,known_old_value:30,physical_count_verified:false,complete:false,full_quantity:null});
  expect(await inv(next,'product',stockProduct)).toMatchObject({success:true,period_side:'new',known_old_quantity:3,known_new_quantity:null,full_quantity:null});
  await a.query('SAVEPOINT inventory_refusal');
  try{await expect(actor(a,ids.users.owner,"SELECT public.get_inventory_item_statement($1,'product',$2,$3,$4,$4) r",[ids.branchA,stockProduct,ids.whA,day])).rejects.toThrow('FISCAL_PERIOD_FINANCIAL_ARCHIVE_REQUIRED');}
  finally{await a.query('ROLLBACK TO SAVEPOINT inventory_refusal');await a.query('RELEASE SAVEPOINT inventory_refusal');}
  await a.query('ROLLBACK');expect(await receipts()).toBe(0);expect(await state()).toEqual(originals);

 },55000);
});
