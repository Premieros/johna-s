/** Native, owned disposable DB only: actual final day source pin materialization.
 * No live confirmation, balance, closure, permissions or data.
 */
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {attachRawComponentToUnit} from './componentTestFixtures';

const originalUrl=getDbUrl();
let enabled=false;
try{enabled=process.env.GITHUB_ACTIONS==='true'&&process.env.CI==='true'&&['localhost','127.0.0.1','[::1]'].includes(new URL(originalUrl).hostname);}catch{/* hosted native only */}
type Result={success?:boolean;error?:string;detail?:string;capture_id?:string;receipt_id?:string;replay?:boolean;shift_id?:string;sale_id?:string;daily_close_id?:string;historically_certified?:boolean};
describe.skipIf(!enabled)('private native final-day pin materializer, no fiscal seal',()=>{
 let control:pg.Client,a:pg.Client,b:pg.Client,observer:pg.Client,ids:RlsIds;
 const database='qa_final_pin_materializer_'+randomUUID().replace(/-/g,'');
 let created=false,org='',otherOrg='';
 const product=randomUUID(),unit=randomUUID(),employeeCustomer=randomUUID(),supplierCustomer=randomUUID(),oldCreditSale=randomUUID(),oldCreditPurchase=randomUUID();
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
  if(!/^qa_final_pin_materializer_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
  control=openDb(originalUrl);await control.connect();await control.query('CREATE DATABASE "'+database+'"');created=true;
  const url=new URL(originalUrl);url.pathname='/'+database;const dbUrl=url.toString();
  const migrate=(args:string[])=>execFileSync(process.execPath,['scripts/db/apply-migration.js',...args],{env:{...process.env,SUPABASE_DB_URL:dbUrl},encoding:'utf8',maxBuffer:20*1024*1024});
  migrate(['--file','supabase/ci/stub_auth.sql']);migrate(['--dir','supabase/migrations']);
  for(const path of ['supabase/ci/disable_subscription_guard.sql','supabase/ci/seed_raw_material_branch.sql','supabase/ci/permission_first_role_fixture.sql'])migrate(['--file',path]);
  a=openDb(dbUrl);b=openDb(dbUrl);observer=openDb(dbUrl);for(const db of [a,b,observer])await db.connect();
  await observer.query('BEGIN');ids=await seedRlsFixture(observer);expect(await canImpersonate(observer)).toBe(true);
  org=(await observer.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  otherOrg=(await observer.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchB])).rows[0].organization_id;
  await observer.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','branch_manager','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'])]);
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
  // Individually known synthetic outstanding obligations predate the final
  // ordinary workday. They are not used to infer a cash/card/bank holding.
  await observer.query("INSERT INTO public.customers(id,name,branch_id,customer_type) VALUES($1,'QA carried employee',$2,'employee')",[employeeCustomer,ids.branchA]);
  await observer.query(`INSERT INTO public.sales(id,invoice_number,customer_id,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,refunded_amount,payment_method,status,created_at)
   VALUES($1,$2,$3,$4,$5,100,0,0,100,0,0,'credit','completed','2025-12-30T12:00:00Z')`,[oldCreditSale,'QA-OLD-AR-'+oldCreditSale,employeeCustomer,ids.branchA,ids.whA]);
  await observer.query("INSERT INTO public.suppliers(id,name,branch_id) VALUES($1,'QA carried supplier',$2)",[supplierCustomer,ids.branchA]);
  await observer.query(`INSERT INTO public.purchases(id,invoice_number,supplier_id,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,returned_amount,payment_method,status,created_at)
   VALUES($1,$2,$3,$4,$5,80,0,0,80,0,0,'credit','completed','2025-12-30T12:00:00Z')`,[oldCreditPurchase,'QA-OLD-AP-'+oldCreditPurchase,supplierCustomer,ids.branchA,ids.whA]);
  await observer.query('COMMIT');
  // Actually close the prior synthetic probe shift under original inactive path.
  // A real later configured nominal start excludes seeded probe rows; no prior
  // timestamp is rewritten or fabricated.
  await a.query('BEGIN');expect(await operation(a,ids.users.cashier,"SELECT public.close_shift($1,0,'QA prior probe close') r",[ids.shiftA])).toMatchObject({success:true});await a.query('COMMIT');
 },180000);
 afterAll(async()=>{
  for(const db of [a,b,observer])if(db){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});}
  if(control){if(created)await control.query('DROP DATABASE "'+database+'" WITH (FORCE)');await control.end();}
 },30000);
 it('materializes actual final close and refuses missing holdings assessment or annual seal',async()=>{
  // Configured actual nominal start after seed records, then a real cutoff.
  const times=(await observer.query<{start:Date;cutoff:Date}>("SELECT date_trunc('second',statement_timestamp()+interval '2 seconds') start,date_trunc('second',statement_timestamp()+interval '18 seconds') cutoff")).rows[0];
  await observer.query("UPDATE public.branch_settings SET business_day_mode='fixed_time',business_day_start=($2::timestamptz AT TIME ZONE 'Africa/Cairo')::time,business_day_end=($3::timestamptz AT TIME ZONE 'Africa/Cairo')::time WHERE branch_id=$1",[ids.branchA,times.start,times.cutoff]);
  await observer.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))+0.15)::float8)',[times.start]);
  const day=(await observer.query<{d:string}>('SELECT private.current_fixed_business_date($1,now())::text d',[ids.branchA])).rows[0].d;
  const next=(await observer.query<{d:string}>('SELECT ($1::date+1)::text d',[day])).rows[0].d;
  await observer.query('INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,$3) ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at',[ids.branchA,day,times.start]);
  await observer.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0),($4,$5,$3,0)',[ids.branchA,org,day,ids.branchB,otherOrg]);
  expect((await observer.query<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[org,ids.branchA])).rows[0].d).toBe(day);
  for(const fn of ['fiscal_stage_ready','fiscal_shift_open_stage_ready','fiscal_sale_stage_ready','fiscal_shift_close_stage_ready','fiscal_manual_day_close_ready','fiscal_refund_stage_ready']){
   await observer.query('CREATE OR REPLACE FUNCTION private.'+fn+'(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$');
  }
  const request=randomUUID();
  await a.query('BEGIN');const denied=await actor(a,ids.users.super_admin,'SELECT private.fiscal_capture_prospective_boundary($1,$2,$3) r',[org,day,request]);
  expect(denied).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  const capture=await actor(a,ids.users.owner,'SELECT private.fiscal_capture_prospective_boundary($1,$2,$3) r',[org,day,request]);
  expect(capture,JSON.stringify(capture)).toMatchObject({success:true,replay:false});const cap=capture.capture_id!;await a.query('COMMIT');
  await observer.query('SELECT private.fiscal_assert_open_date($1,$2,$3)',[org,ids.branchA,day]); // no receipt: historical behavior
  await a.query('BEGIN');const opened=await open(a);expect(opened).toMatchObject({success:true});await a.query('COMMIT');
  const shift=opened.shift_id!;
  await a.query('BEGIN');const sold=await sale(a,shift);expect(sold,JSON.stringify(sold)).toMatchObject({success:true});await a.query('COMMIT');
  const oldSale=sold.sale_id!;
  await a.query('BEGIN');expect(await operation(a,ids.users.cashier,"SELECT public.close_shift($1,22,'QA prospective counted close') r",[shift])).toMatchObject({success:true,expected:20,actual:22,difference:2});await a.query('COMMIT');
  expect(await rev()).toBe(3);expect(await qty()).toBe(9);
  const materialize=async(db:pg.Client,revision:number,choices:unknown={},who=ids.users.owner)=>
   actor(db,who,'SELECT private.fiscal_materialize_prospective_final_day_pin($1,$2,$3,$4) r',[org,cap,{[ids.branchA]:revision},choices]);
  await a.query('BEGIN');expect(await materialize(a,3)).toMatchObject({success:false,error:'FISCAL_REAL_CUTOFF_REQUIRED'});await a.query('ROLLBACK');
  await observer.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))+0.15)::float8)',[times.cutoff]);
  await a.query('BEGIN');const close=await operation(a,ids.users.super_admin,'SELECT public.day_close($1,$2::date) r',[ids.branchA,day]);expect(close,JSON.stringify(close)).toMatchObject({success:true,already_closed:false});await a.query('COMMIT');
  expect(await rev()).toBe(4);
  expect((await observer.query('SELECT business_date::text d FROM public.business_day_state WHERE branch_id=$1',[ids.branchA])).rows[0].d).toBe(next);
  const originals=async()=> (await observer.query(`SELECT
   (SELECT to_jsonb(c) FROM public.daily_closes c WHERE id=$1) close,
   (SELECT to_jsonb(s) FROM public.sales s WHERE id=$2) actual_sale,
   (SELECT to_jsonb(s) FROM public.sales s WHERE id=$3) employee_obligation,
   (SELECT to_jsonb(p) FROM public.purchases p WHERE id=$4) supplier_obligation,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.treasury_accounts t WHERE branch_id=$5) accounts,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.treasury_transactions t WHERE branch_id=$5) transactions,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.journal_entries t WHERE branch_id=$5) journals,
   (SELECT md5(jsonb_agg(to_jsonb(b) ORDER BY id)::text) FROM public.inventory_unit_batches b WHERE branch_id=$5) inventory,
   (SELECT to_jsonb(s) FROM public.business_day_state s WHERE branch_id=$5) day_state`,
   [close.daily_close_id,oldSale,oldCreditSale,oldCreditPurchase,ids.branchA])).rows;
  const original=await originals();
  expect(original[0].employee_obligation).toMatchObject({total:100,paid_amount:0});
  expect(original[0].supplier_obligation).toMatchObject({total:80,paid_amount:0});
  const digest=(await observer.query('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[close.daily_close_id])).rows[0].d;
  const native=(await observer.query('SELECT md5(to_jsonb(s)::text) d FROM private.fiscal_manual_day_close_source s WHERE daily_close_id=$1',[close.daily_close_id])).rows[0].d;
  const counted=(await observer.query('SELECT md5(to_jsonb(s)::text) d FROM private.fiscal_shift_close_source s WHERE shift_id=$1',[shift])).rows[0].d;
  const pinCount=async()=> (await observer.query<{n:number}>('SELECT count(*)::int n FROM private.fiscal_prospective_old_daily_close_pin WHERE capture_id=$1',[cap])).rows[0].n;
  const assessmentCount=async()=> (await observer.query<{n:number}>('SELECT count(*)::int n FROM private.fiscal_prospective_opening_evidence WHERE capture_id=$1',[cap])).rows[0].n;
  expect(await pinCount()).toBe(0);expect(await assessmentCount()).toBe(0);expect(await receipts()).toBe(0);expect(await rev()).toBe(4);
  await a.query('BEGIN');expect(await materialize(a,4,{},ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await materialize(a,3)).toMatchObject({success:false,error:'FISCAL_FINAL_PIN_STALE_OR_ALREADY_CONFIRMED'});await a.query('ROLLBACK');
  // A canonical saved report without its exact digest cannot be materialized.
  await a.query('BEGIN');await a.query("UPDATE public.daily_closes SET report_snapshot=report_snapshot||'{\"cash_after_outflows\":999}'::jsonb WHERE id=$1",[close.daily_close_id]);
  expect(await materialize(a,4)).toMatchObject({success:false,error:'FISCAL_FINAL_NATIVE_SOURCE_REQUIRED'});await a.query('ROLLBACK');
  expect(await pinCount()).toBe(0);expect(await originals()).toEqual(original);
  await a.query('BEGIN');const tentative=await materialize(a,4);
  expect(tentative,JSON.stringify(tentative)).toMatchObject({success:true,ready:false,partial_materializer:true,new_pins:1,historically_certified:false,
   branches:{[ids.branchA]:{daily_close_id:close.daily_close_id,source_digest:digest,native_close_source_digest:native,cash_after_outflows_movement:20,
   counted_drawers:[{shift_id:shift,source_digest:counted,counted_drawer_cash:22,expected_drawer_cash:20,difference:2}],
   opening_proposals:{cash:{historical_amount:null,proposed_reporting_opening:null,assessment_status:'not_materialized',applied:false},
    card:{historical_amount:null,proposed_reporting_opening:null},bank:{historical_amount:null,proposed_reporting_opening:null}}}},
   opening_assessments_created:false,receipt_created:false,operational_holdings_changed:false,owner_confirmation_available:false});
  expect(await pinCount()).toBe(0);await a.query('ROLLBACK');expect(await pinCount()).toBe(0);
  const choices={ [ids.branchA]:{card:{mode:'default_zero_unverified',amount:0,reason:'QA owner explicitly proposes reporting-only zero, pending assessment'}}};
  await a.query('BEGIN');const committed=await materialize(a,4,choices);
  expect(committed,JSON.stringify(committed)).toMatchObject({success:true,ready:false,new_pins:1,branches:{[ids.branchA]:{
   opening_proposals:{card:{historical_amount:null,assessment_status:'not_materialized',proposed_reporting_opening:0,proposal_mode:'default_zero_unverified',applied:false},
   cash:{historical_amount:null,proposed_reporting_opening:null},bank:{historical_amount:null,proposed_reporting_opening:null}}}}});
  await a.query('COMMIT');expect(await pinCount()).toBe(1);
  expect((await observer.query('SELECT daily_close_id,source_digest,report_snapshot FROM private.fiscal_prospective_old_daily_close_pin WHERE capture_id=$1',[cap])).rows)
   .toEqual([{daily_close_id:close.daily_close_id,source_digest:digest,report_snapshot:original[0].close.report_snapshot}]);
  await a.query('BEGIN');expect(await materialize(a,4,choices)).toMatchObject({success:true,new_pins:0});await a.query('COMMIT');expect(await pinCount()).toBe(1);
  // A recorded known assessment cannot be proposed as zero. Synthetic only;
  // this materializer never asserts such evidence is independently verified.
  await a.query('BEGIN');await a.query("INSERT INTO private.fiscal_prospective_opening_evidence(capture_id,branch_id,category,evidence_revision,historical_amount,source_reference) VALUES($1,$2,'card',4,42,'QA separately assessed source')",[cap,ids.branchA]);
  expect(await materialize(a,4,choices)).toMatchObject({success:false,error:'FISCAL_OPENING_CHOICE_CONFLICT'});await a.query('ROLLBACK');
  await a.query('BEGIN');const bad={ [ids.branchA]:{card:{mode:'default_zero_unverified',amount:1,reason:'QA invalid'}}};
  expect(await materialize(a,4,bad)).toMatchObject({success:false,error:'FISCAL_OPENING_CHOICE_CONFLICT'});await a.query('ROLLBACK');
  await a.query('BEGIN');await expect(a.query("UPDATE private.fiscal_prospective_old_daily_close_pin SET report_snapshot='{}' WHERE capture_id=$1",[cap])).rejects.toThrow();await a.query('ROLLBACK');
  expect(await pinCount()).toBe(1);expect(await assessmentCount()).toBe(0);expect(await receipts()).toBe(0);
  expect(await originals()).toEqual(original);expect(await rev()).toBe(4);expect(await qty()).toBe(9);
  expect((await observer.query('SELECT sealed_through FROM private.fiscal_period_registry WHERE branch_id=$1',[ids.branchA])).rows[0].sealed_through).toBeNull();
  expect((await observer.query('SELECT private.fiscal_prospective_ready($1) ready',[org])).rows[0].ready).toBe(false);
 },55000);
});
