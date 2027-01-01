/** Native, owned disposable DB only: selected actual obligation source materialization.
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
type Result={success?:boolean;error?:string;detail?:string;capture_id?:string;receipt_id?:string;replay?:boolean;shift_id?:string;sale_id?:string;daily_close_id?:string;historically_certified?:boolean;purchase_id?:string;payment_id?:string;treasury_transaction_id?:string};
describe.skipIf(!enabled)('private selected actual employee/AP obligation source manifest',()=>{
 let control:pg.Client,a:pg.Client,b:pg.Client,observer:pg.Client,ids:RlsIds;
 const database='qa_selected_obligation_manifest_'+randomUUID().replace(/-/g,'');
 let created=false,org='',otherOrg='';
 const product=randomUUID(),unit=randomUUID(),employeeCustomer=randomUUID(),supplierCustomer=randomUUID(),raw=randomUUID(),measure=randomUUID();
 let oldCreditSale='',oldCreditPurchase='',oldCustomerPayment='',oldSupplierPayment='';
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
  if(!/^qa_selected_obligation_manifest_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
  control=openDb(originalUrl);await control.connect();await control.query('CREATE DATABASE "'+database+'"');created=true;
  const url=new URL(originalUrl);url.pathname='/'+database;const dbUrl=url.toString();
  const migrate=(args:string[])=>execFileSync(process.execPath,['scripts/db/apply-migration.js',...args],{env:{...process.env,SUPABASE_DB_URL:dbUrl},encoding:'utf8',maxBuffer:20*1024*1024});
  migrate(['--file','supabase/ci/stub_auth.sql']);migrate(['--dir','supabase/migrations']);
  for(const path of ['supabase/ci/disable_subscription_guard.sql','supabase/ci/seed_raw_material_branch.sql','supabase/ci/permission_first_role_fixture.sql'])migrate(['--file',path]);
  a=openDb(dbUrl);b=openDb(dbUrl);observer=openDb(dbUrl);for(const db of [a,b,observer]){await db.connect();await db.query("SET TIME ZONE 'Africa/Cairo'");}
  await observer.query('BEGIN');ids=await seedRlsFixture(observer);expect(await canImpersonate(observer)).toBe(true);
  org=(await observer.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  otherOrg=(await observer.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchB])).rows[0].organization_id;
  await observer.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','branch_manager','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','customers.view','suppliers.view'])]);
  // Whole-scope observation requires all five reader permissions; assign
  // only the isolated actual owner fixture, never relax the real guards.
  await observer.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='owner'",[JSON.stringify(['accounting.treasury.transfer','inventory.view','raw_materials.view','inventory.ledger.view','warehouses.view','reports.costing','pos.view','pos.kds_view','shifts.view','waste.view','approvals.review','purchases.view','purchases.requests','purchases.rfq','purchases.receiving'])]);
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
  // Actual canonical old credit documents and selected partial receipts
  // before the real final workday starts. No timestamps are rewritten.
  await observer.query("INSERT INTO public.customers(id,name,branch_id,customer_type) VALUES($1,'QA carried employee',$2,'employee')",[employeeCustomer,ids.branchA]);
  await observer.query("INSERT INTO public.suppliers(id,name,branch_id) VALUES($1,'QA carried supplier',$2)",[supplierCustomer,ids.branchA]);
  await observer.query("INSERT INTO public.units(id,code,name,symbol,is_active) VALUES($1,$2,'QA Gram','g',true)",[measure,'QA-G-'+measure]);
  await observer.query("INSERT INTO public.raw_materials(id,code,name,unit_id,min_stock,default_cost,is_active,branch_id) VALUES($1,$2,'QA carried purchase raw',$3,0,0,true,$4)",[raw,'QA-RAW-'+raw,measure,ids.branchA]);
  await observer.query('COMMIT');
  await a.query('BEGIN');
  const credit=await operation(a,ids.users.cashier,`SELECT public.process_sale(
   p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := $4,p_salesperson_id := NULL,
   p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,p_paid_amount := 0,
   p_payment_method := 'credit',p_status := 'completed',p_items := $5::jsonb,p_shift_id := $6,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,
   ['QA-OLD-CREDIT-'+randomUUID(),ids.branchA,ids.whA,employeeCustomer,items,ids.shiftA]);
  expect(credit,JSON.stringify(credit)).toMatchObject({success:true});oldCreditSale=credit.sale_id!;await a.query('COMMIT');
  await a.query('BEGIN');const collected=await operation(a,ids.users.super_admin,"SELECT public.receive_payment($1,$2,5,'cash',$3,'QA carried partial receipt') r",[employeeCustomer,ids.branchA,oldCreditSale]);
  expect(collected,JSON.stringify(collected)).toMatchObject({success:true});oldCustomerPayment=collected.payment_id!;await a.query('COMMIT');
  await a.query('BEGIN');const purchased=await operation(a,ids.users.super_admin,"SELECT public.process_purchase($1,$2,$3,$4,80,0,0,80,0,'credit','completed',NULL,$5::jsonb) r",
   ['QA-OLD-PURCHASE-'+randomUUID(),supplierCustomer,ids.branchA,ids.whA,JSON.stringify([{raw_material_id:raw,unit_name:'kg',quantity:1,unit_cost:80}])]);
  expect(purchased,JSON.stringify(purchased)).toMatchObject({success:true});oldCreditPurchase=purchased.purchase_id!;await a.query('COMMIT');
  const cash=(await observer.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[ids.branchA])).rows[0].id;
  await a.query('BEGIN');expect(await operation(a,ids.users.super_admin,'SELECT public.process_treasury_deposit($1,$2,200,$3) r',[ids.branchA,cash,'QA legitimate old cash funding'])).toMatchObject({success:true});await a.query('COMMIT');
  await a.query('BEGIN');const paid=await operation(a,ids.users.super_admin,'SELECT public.pay_supplier_from_treasury($1,$2,20,$3,$4,$5) r',[supplierCustomer,ids.branchA,cash,oldCreditPurchase,'QA carried partial supplier payment']);
  expect(paid,JSON.stringify(paid)).toMatchObject({success:true});oldSupplierPayment=paid.payment_id!;await a.query('COMMIT');
  // Actually close the prior synthetic probe shift under original inactive path.
  // A real later configured nominal start excludes seeded probe rows; no prior
  // timestamp is rewritten or fabricated.
  await a.query('BEGIN');expect(await operation(a,ids.users.cashier,"SELECT public.close_shift($1,0,'QA prior probe close') r",[ids.shiftA])).toMatchObject({success:true});await a.query('COMMIT');
 },180000);
 afterAll(async()=>{
  for(const db of [a,b,observer])if(db){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});}
  if(control){if(created)await control.query('DROP DATABASE "'+database+'" WITH (FORCE)');await control.end();}
 },30000);
 it('materializes selected actual old obligations and exact partial links after final source pin',async()=>{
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
  expect(await rev()).toBe(3);expect(await qty()).toBe(8);
  const pin=async(db:pg.Client)=>actor(db,ids.users.owner,'SELECT private.fiscal_materialize_prospective_final_day_pin($1,$2,$3) r',[org,cap,{[ids.branchA]:4}]);
  await observer.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))+0.15)::float8)',[times.cutoff]);
  await a.query('BEGIN');const close=await operation(a,ids.users.super_admin,'SELECT public.day_close($1,$2::date) r',[ids.branchA,day]);expect(close,JSON.stringify(close)).toMatchObject({success:true,already_closed:false});await a.query('COMMIT');
  expect(await rev()).toBe(4);
  expect((await observer.query('SELECT business_date::text d FROM public.business_day_state WHERE branch_id=$1',[ids.branchA])).rows[0].d).toBe(next);
  const materialize=async(db:pg.Client,sales=[oldCreditSale],purchases=[oldCreditPurchase],who=ids.users.owner,revision=4)=>
   actor(db,who,'SELECT private.fiscal_materialize_selected_obligation_manifest($1,$2,$3,$4,$5,$6) r',[org,cap,ids.branchA,{[ids.branchA]:revision},sales,purchases]);
  const count=async()=> (await observer.query<{n:number}>('SELECT count(*)::int n FROM private.fiscal_selected_obligation_manifest WHERE capture_id=$1',[cap])).rows[0].n;
  await a.query('BEGIN');expect(await materialize(a)).toMatchObject({success:false,error:'FISCAL_OBLIGATION_FINAL_PIN_REQUIRED'});
  expect(await actor(a,ids.users.owner,'SELECT private.fiscal_inspect_saved_close_evidence($1,$2) r',[org,day])).toMatchObject({success:false,error:'FISCAL_END_NOT_ELAPSED'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await pin(a)).toMatchObject({success:true,new_pins:1,ready:false});await a.query('COMMIT');
  const state=async()=> (await observer.query(`SELECT
   (SELECT md5(to_jsonb(c)::text) FROM public.daily_closes c WHERE id=$1) closed,
   (SELECT to_jsonb(s) FROM public.sales s WHERE id=$5) final_sale,
   (SELECT to_jsonb(s) FROM public.sales s WHERE id=$2) employee_obligation,
   (SELECT to_jsonb(p) FROM public.purchases p WHERE id=$3) supplier_obligation,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.customer_payments t WHERE branch_id=$4) customer_receipts,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.supplier_payments t WHERE branch_id=$4) supplier_payments,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.supplier_payment_allocations t WHERE branch_id=$4) supplier_allocations,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.treasury_accounts t WHERE branch_id=$4) accounts,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.treasury_transactions t WHERE branch_id=$4) treasury,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.journal_entries t WHERE branch_id=$4) journals,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.inventory_unit_batches t WHERE branch_id=$4) inventory,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.raw_material_batches t WHERE branch_id=$4) raw_inventory`,
   [close.daily_close_id,oldCreditSale,oldCreditPurchase,ids.branchA,oldSale])).rows;
  const originals=await state();
  expect(originals[0].employee_obligation).toMatchObject({total:20,paid_amount:5});
  expect(originals[0].supplier_obligation).toMatchObject({total:80,paid_amount:20});
  const arSource=(await observer.query(`SELECT s.id source_id,md5(to_jsonb(s)::text) invoice_digest,j.id journal_id,
   md5(to_jsonb(j)::text) journal_digest,cp.id payment_id,md5(to_jsonb(cp)::text) payment_digest,pj.id payment_journal_id
   FROM public.sales s JOIN public.journal_entries j ON j.reference_type='sale' AND j.reference_id=s.id
   JOIN public.customer_payments cp ON cp.sale_id=s.id JOIN public.journal_entries pj ON pj.reference_type='payment' AND pj.reference_id=cp.id
   WHERE s.id=$1`,[oldCreditSale])).rows[0];
  const apSource=(await observer.query(`SELECT p.id source_id,md5(to_jsonb(p)::text) invoice_digest,j.id journal_id,md5(to_jsonb(j)::text) journal_digest,
   sp.id payment_id,md5(to_jsonb(sp)::text) payment_digest,a.id allocation_id,md5(to_jsonb(a)::text) allocation_digest,
   t.id treasury_transaction_id,md5(to_jsonb(t)::text) transaction_digest,pj.id payment_journal_id
   FROM public.purchases p JOIN public.journal_entries j ON j.reference_type='purchase' AND j.reference_id=p.id
   JOIN public.supplier_payments sp ON sp.purchase_id=p.id JOIN public.supplier_payment_allocations a ON a.supplier_payment_id=sp.id
   JOIN public.treasury_transactions t ON t.id=sp.treasury_transaction_id JOIN public.journal_entries pj ON pj.reference_type='supplier_payment' AND pj.reference_id=sp.id
   WHERE p.id=$1`,[oldCreditPurchase])).rows[0];
  expect(arSource.payment_id).toBe(oldCustomerPayment);expect(apSource.payment_id).toBe(oldSupplierPayment);
  await a.query('BEGIN');expect(await materialize(a,[oldCreditSale],[oldCreditPurchase],ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_OBLIGATION_OWNER_REQUIRED'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await materialize(a,[oldCreditSale],[oldCreditPurchase],ids.users.owner,3)).toMatchObject({success:false,error:'FISCAL_OBLIGATION_MANIFEST_STALE'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await materialize(a,[oldCreditSale,oldCreditSale],[oldCreditPurchase])).toMatchObject({success:false,error:'FISCAL_SELECTED_OBLIGATION_SCOPE_INVALID'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await materialize(a,[oldCreditSale],[ids.purchB])).toMatchObject({success:false,error:'FISCAL_SELECTED_AP_INVOICE_UNSUPPORTED'});await a.query('ROLLBACK');expect(await count()).toBe(0);
  // Explicit receipt provenance is necessary; a calendar posting conflict and
  // an aggregate unallocated receipt must not be accepted as known.
  await a.query('BEGIN');await a.query('UPDATE public.journal_entries SET entry_date=entry_date+1 WHERE id=$1',[arSource.payment_journal_id]);
  expect(await materialize(a)).toMatchObject({success:false,error:'FISCAL_SELECTED_AR_RECEIPT_UNKNOWN'});await a.query('ROLLBACK');
  await a.query('BEGIN');await a.query("INSERT INTO public.customer_payments(customer_id,branch_id,amount,payment_method,reference_number) VALUES($1,$2,1,'cash',$3)",[employeeCustomer,ids.branchA,'QA-AGG-'+randomUUID()]);
  expect(await materialize(a)).toMatchObject({success:false,error:'FISCAL_SELECTED_AR_AGGREGATE_OR_LEGACY_UNKNOWN'});await a.query('ROLLBACK');
  expect(await count()).toBe(0);expect(await state()).toEqual(originals);
  await a.query('BEGIN');const tentative=await materialize(a);
  expect(tentative,JSON.stringify({tentative,arSource,apSource})).toMatchObject({success:true,ready:false,historically_certified:false,selected_only:true,new_sources:2,
   sources:[
    {kind:'employee_credit',source_id:oldCreditSale,party_id:employeeCustomer,principal:20,known_recorded_paid:5,known_selected_due:15,
     invoice_digest:arSource.invoice_digest,original_journal:{journal_id:arSource.journal_id,journal_digest:arSource.journal_digest},
     receipt:{payment_id:oldCustomerPayment,payment_digest:arSource.payment_digest,journal_id:arSource.payment_journal_id,amount:5},cutoff_pin_id:close.daily_close_id,cutoff_pin_digest:originals[0].closed},
    {kind:'supplier_credit',source_id:oldCreditPurchase,party_id:supplierCustomer,principal:80,known_recorded_paid:20,known_selected_due:60,
     invoice_digest:apSource.invoice_digest,original_journal:{journal_id:apSource.journal_id,journal_digest:apSource.journal_digest},
     payment:{payment_id:oldSupplierPayment,payment_digest:apSource.payment_digest,allocation_id:apSource.allocation_id,allocation_digest:apSource.allocation_digest,
      treasury_transaction_id:apSource.treasury_transaction_id,treasury_transaction_digest:apSource.transaction_digest,journal_id:apSource.payment_journal_id,amount:20},cutoff_pin_id:close.daily_close_id,cutoff_pin_digest:originals[0].closed}],
   opening_assessments_created:false,receipt_created:false,operational_holdings_changed:false});
  expect(await count()).toBe(0);await a.query('ROLLBACK');expect(await count()).toBe(0);
  await a.query('BEGIN');const committed=await materialize(a);expect(committed).toEqual(tentative);await a.query('COMMIT');
  expect(await count()).toBe(2);
  await a.query('BEGIN');expect(await materialize(a)).toMatchObject({success:true,new_sources:0});await a.query('COMMIT');expect(await count()).toBe(2);
  await a.query('BEGIN');await expect(a.query("UPDATE private.fiscal_selected_obligation_manifest SET source_manifest='{}' WHERE capture_id=$1",[cap])).rejects.toThrow();await a.query('ROLLBACK');
  expect(await state()).toEqual(originals);expect(await rev()).toBe(4);expect(await qty()).toBe(8);expect(await receipts()).toBe(0);
  expect((await observer.query('SELECT count(*)::int n FROM private.fiscal_prospective_opening_evidence WHERE capture_id=$1',[cap])).rows[0].n).toBe(0);
  expect((await observer.query('SELECT sealed_through FROM private.fiscal_period_registry WHERE branch_id=$1',[ids.branchA])).rows[0].sealed_through).toBeNull();
  expect((await observer.query('SELECT private.fiscal_prospective_ready($1) ready',[org])).rows[0].ready).toBe(false);
  // Actual source census was captured before the synthetic receipt. Bind it
  // explicitly to that receipt; this does not execute the disabled owner seal.
  await a.query('BEGIN');
  // The two RLS probe journals are intentionally unbalanced or line-less.
  // Prove refusal first, then remove just those seeds in rollback only.
  const contradicted=await actor(a,ids.users.owner,'SELECT private.fiscal_observe_recorded_gl_archive($1,$2,$3) r',[org,cap,[ids.branchA]]);
  expect(contradicted,JSON.stringify(contradicted)).toMatchObject({[ids.branchA]:{available:false,blocker:'FISCAL_GL_SOURCE_CONTRADICTION'}});
  const probeJournals=[ids.jeA,ids.rows.journal_entries.own];
  await a.query('DELETE FROM public.journal_entry_lines WHERE journal_entry_id=ANY($1::uuid[])',[probeJournals]);
  await a.query('DELETE FROM public.journal_entries WHERE id=ANY($1::uuid[])',[probeJournals]);
  const coverage=await actor(a,ids.users.owner,'SELECT private.fiscal_materialize_whole_scope_coverage($1,$2,$3,$4,$5,NULL) r',[org,day,randomUUID(),cap,{[ids.branchA]:4}]) as Result&{coverage_id?:string;coverage_digest?:string};
  expect(coverage,JSON.stringify(coverage)).toMatchObject({success:true,ready:false,coverage_id:expect.any(String),coverage_digest:expect.any(String)});
  const terminal=(await a.query<{report_snapshot:{window_start:string;window_end:string}}>('SELECT report_snapshot FROM public.daily_closes WHERE id=$1',[close.daily_close_id])).rows[0].report_snapshot;
  await a.query(`INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings,coverage_id,coverage_digest)
    VALUES($1,$2,$3,$4,$5,$6,$7,'{}','{}',$8,$9)`,
   [org,cap,randomUUID(),ids.users.owner,day,{[ids.branchA]:4},{[ids.branchA]:{daily_close_id:close.daily_close_id,digest:originals[0].closed,window_start:terminal.window_start,window_end:terminal.window_end,confirmed_new_start:next}},coverage.coverage_id,coverage.coverage_digest]);
  const report=(date:string,who=ids.users.owner,branch=ids.branchA)=>actor(a,who,'SELECT public.get_fiscal_obligation_report($1,$2,$3) r',[branch,date,'both']);
  expect(await report(day)).toMatchObject({success:true,receipt_exists:true,period_side:'old',coverage_bound:true,complete:false,
   accounts:{ar:{candidate_records:expect.any(Number),known_selected_documents:1,known_selected_old_due:15,full_ending_due:null},
             ap:{candidate_records:expect.any(Number),known_selected_documents:1,known_selected_old_due:60,full_ending_due:null}}});
  expect(await report(next)).toMatchObject({success:true,period_side:'new',complete:false,
   accounts:{ar:{known_selected_old_due:15,verified_new_documents:0,known_selected_new_due:null,full_ending_due:null},
             ap:{known_selected_old_due:60,verified_new_documents:0,known_selected_new_due:null,full_ending_due:null}}});
  const gl=await actor(a,ids.users.owner,"SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'ledger',NULL,NULL,NULL,NULL) r",[ids.branchA,day]);
  expect(gl,JSON.stringify(gl)).toMatchObject({success:true,mode:'ledger',period_side:'old',archive_available:true,
   posting_dates_only:true,complete:false,opening:null,ending:null,rows:expect.arrayContaining([expect.objectContaining({debit:20}),expect.objectContaining({credit:80})])});
  expect(gl).not.toHaveProperty('source_packet');
  const unboundGl=await actor(a,ids.users.owner,"SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'ledger',NULL,NULL,NULL,NULL) r",[ids.branchA,next]);
  expect(unboundGl).toMatchObject({success:true,mode:'ledger',period_side:'new',archive_available:false,opening:null,ending:null,rows:null});
  await a.query('SAVEPOINT ledger_refusal');
  try{await expect(actor(a,ids.users.owner,'SELECT public.get_general_ledger($1,NULL,$2,$2) r',[ids.branchA,day])).rejects.toThrow('FISCAL_PERIOD_FINANCIAL_ARCHIVE_REQUIRED');}
  finally{await a.query('ROLLBACK TO SAVEPOINT ledger_refusal');await a.query('RELEASE SAVEPOINT ledger_refusal');}
  expect(await report(day,ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_OBLIGATION_OWNER_REQUIRED'});
  expect(await report(day,ids.users.owner,ids.branchB)).toMatchObject({success:false,error:'FISCAL_OBLIGATION_ACCESS_REQUIRED'});
  for(const fn of ['get_ar_aging','get_ap_aging','get_aging_summary']){
   await a.query('SAVEPOINT report_block');
   try{await expect(actor(a,ids.users.owner,'SELECT public.'+fn+'($1,$2) r',[ids.branchA,day])).rejects.toThrow('FISCAL_PERIOD_OBLIGATION_REPORT_REQUIRED');}
   finally{await a.query('ROLLBACK TO SAVEPOINT report_block');await a.query('RELEASE SAVEPOINT report_block');}
  }
  for(const [query,args] of [
    ["SELECT public.receive_payment($1,$2,15,'cash',$3,NULL) r",[employeeCustomer,ids.branchA,oldCreditSale]],
    ["SELECT public.pay_supplier($1,$2,60,'cash',$3,NULL) r",[supplierCustomer,ids.branchA,oldCreditPurchase]]
  ] as const){
   await a.query('SAVEPOINT blocked_writer');
   try{let result:unknown;try{result=await actor(a,ids.users.super_admin,query,[...args]);}catch(e){result=String(e);}
    expect(JSON.stringify(result)).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
   }finally{await a.query('ROLLBACK TO SAVEPOINT blocked_writer');await a.query('RELEASE SAVEPOINT blocked_writer');}
  }
  await a.query('ROLLBACK');expect(await receipts()).toBe(0);expect(await state()).toEqual(originals);

 },55000);
});
