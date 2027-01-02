/** Native rollback-only explicit selected invoice full collection. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {attachRawComponentToUnit} from './componentTestFixtures';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success?:boolean;error?:string;detail?:string;payment_id?:string;unapplied?:number};
describe.skipIf(!local)('inactive selected employee AR invoice projection',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',otherOrg='';
 const product=randomUUID(),unit=randomUUID(),employeeCustomer=randomUUID();
 const oldStamp='2025-12-30T12:00:00Z',oldDate='2025-12-30';
 async function receive(amount:number,sale:string|null,method='cash',actor=ids.users.super_admin){
  const r=await runAsPersist(db,actor,'SELECT public.receive_payment($1,$2,$3,$4,$5,$6) result',[employeeCustomer,ids.branchA,amount,method,sale,'QA carried customer settlement']);
  expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 async function invoice(amount:number){
  const id=randomUUID();
  await db.query(`INSERT INTO public.sales(id,invoice_number,customer_id,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,refunded_amount,payment_method,status,created_at)
    VALUES($1,$2,$3,$4,$5,$6,0,0,$6,0,0,'credit','completed',$7)`,[id,'QA-'+id,ids.custA,ids.branchA,ids.whA,amount,oldStamp]);return id;
 }
 async function actualCreditSale(amount:number){
  const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:amount,discount_amount:0,bonus_quantity:0,total:amount}]);
  const r=await runAsPersist(db,ids.users.cashier,`SELECT public.process_sale(
   p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := $4,p_salesperson_id := NULL,
   p_subtotal := $5,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := $5,p_paid_amount := 0,
   p_payment_method := 'credit',p_status := 'completed',p_items := $6::jsonb,p_shift_id := $7,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,
   ['QA-OLD-AR-'+randomUUID(),ids.branchA,ids.whA,employeeCustomer,amount,items,ids.shiftA]);
  expect(r.error).toBeUndefined();const sale=r.rows[0].r as {success:boolean;sale_id:string};
  expect(sale,JSON.stringify(sale)).toMatchObject({success:true});
  const id=sale.sale_id;
  await db.query('UPDATE public.sales SET created_at=$2 WHERE id=$1',[id,oldStamp]);
  await db.query("UPDATE public.journal_entry_lines SET created_at=$2 WHERE journal_entry_id IN(SELECT id FROM public.journal_entries WHERE reference_type='sale' AND reference_id=$1)",[id,oldStamp]);
  await db.query("UPDATE public.journal_entries SET created_at=$2,entry_date=$3 WHERE reference_type='sale' AND reference_id=$1",[id,oldStamp,oldDate]);
  return id;
 }
 async function revision(branch=ids.branchA){
  return Number((await db.query<{n:string}>('SELECT evidence_revision::text n FROM private.fiscal_period_registry WHERE branch_id=$1',[branch])).rows[0].n);
 }
 async function state(){
  return (await db.query(`SELECT
   (SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) FROM public.sales s WHERE branch_id=$1) sales,
   (SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY id)::text) FROM public.customer_payments p WHERE branch_id=$1) payments,
   (SELECT md5(jsonb_agg(to_jsonb(j) ORDER BY id)::text) FROM public.journal_entries j WHERE branch_id=$1) journals,
   (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.branch_id=$1) lines,
   (SELECT md5(jsonb_agg(to_jsonb(c) ORDER BY id)::text) FROM public.daily_closes c WHERE branch_id=$1) saved,
   (SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) FROM public.sales s WHERE branch_id=$2) other`,[ids.branchA,ids.branchB])).rows[0];
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  otherOrg=(await db.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchB])).rows[0].organization_id;
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('old selected invoices can be fully collected after the new date, reports preserved, refusal and atomic rollback',async ctx=>{
  if(!available)return ctx.skip();
  await db.query("SET LOCAL TIME ZONE 'Africa/Cairo'");
  // Original current credit policy allows employee credit only; retain
  // this policy and exercise the supported selected employee invoice route.
  await db.query('SAVEPOINT unsupported_customer_credit');
  try{await expect(invoice(100)).rejects.toThrow('CREDIT_EMPLOYEE_ONLY');}
  finally{await db.query('ROLLBACK TO SAVEPOINT unsupported_customer_credit');await db.query('RELEASE SAVEPOINT unsupported_customer_credit');}
  await db.query("INSERT INTO public.customers(id,name,branch_id,customer_type) VALUES($1,'QA isolated employee credit customer',$2,'employee')",[employeeCustomer,ids.branchA]);
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='owner'",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','customers.view'])]);
  await db.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[ids.whA,ids.branchA]);
  await db.query('INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,$3,10,100,true)',[product,'QA old AR product',ids.branchA]);
  await db.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA old AR unit','ready',$3,10,100,true)",[unit,'QA-AR-'+unit,ids.branchA]);
  await db.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[product,unit]);
  await db.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,10,10)',[unit,ids.branchA,ids.whA]);
  await attachRawComponentToUnit(db,unit,ids.branchA,ids.whA,10,10);
  await db.query('UPDATE public.settings SET tax_enabled=false,tax_rate=0');
  const oldCash=await actualCreditSale(100),oldBank=await actualCreditSale(100);
  expect((await db.query("SELECT total::float8 total FROM public.sales WHERE id=ANY($1::uuid[]) ORDER BY id",[[oldCash,oldBank]])).rows).toEqual([{total:100},{total:100}]);
  const originalJournals=(await db.query("SELECT to_jsonb(j) journal FROM public.journal_entries j WHERE branch_id=$1 AND reference_type='sale' AND reference_id=ANY($2::uuid[]) ORDER BY id",[ids.branchA,[oldCash,oldBank]])).rows;
  expect(originalJournals).toHaveLength(2);
  const day=(await db.query<{d:string}>('SELECT CURRENT_DATE::text d')).rows[0].d;
  const through=(await db.query<{d:string}>('SELECT ($1::date-1)::text d',[day])).rows[0].d;
  await db.query("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time','00:00','00:00') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[ids.branchA]);
  await db.query("INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,$2::date::timestamp AT TIME ZONE 'Africa/Cairo') ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at",[ids.branchA,day]);
  await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0),($4,$5,$3,0)',[ids.branchA,org,oldDate,ids.branchB,otherOrg]);
  expect((await db.query<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[org,ids.branchA])).rows[0].d).toBe(day);
  const bounds=(await db.query<{start:Date;cutoff:Date}>("SELECT ($2::date::timestamp AT TIME ZONE 'Africa/Cairo') start,private.business_day_fixed_cutoff($1,$2) cutoff",[ids.branchA,through])).rows[0];
  const oldPacket={business_day_mode:'fixed_time',window_start:bounds.start,window_end:bounds.cutoff,cash_after_outflows:0,qa_carried_customer_debts:{cash:oldCash,bank:oldBank,total:200}};
  const oldClose=(await db.query<{id:string}>("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,$2,'closed',$3,$3,$4) RETURNING id",[ids.branchA,through,bounds.cutoff,oldPacket])).rows[0].id;
  const frozen=(await db.query('SELECT to_jsonb(c) packet FROM public.daily_closes c WHERE id=$1',[oldClose])).rows;

  const before=await state();
  expect((await db.query<{ready:boolean}>('SELECT private.fiscal_customer_full_receipt_ready($1) ready',[org])).rows[0].ready).toBe(false);
  await db.query('SAVEPOINT inactive_actual');
  try{expect(await receive(100,oldCash)).toMatchObject({success:true,unapplied:0});}
  finally{await db.query('ROLLBACK TO SAVEPOINT inactive_actual');await db.query('RELEASE SAVEPOINT inactive_actual');}
  expect(await state()).toEqual(before);expect(await revision()).toBe(0);
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_customer_full_receipt_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  async function overnight(syntheticCorruption=false){
   if(syntheticCorruption)await db.query('ALTER TABLE public.branch_settings DISABLE TRIGGER fiscal_direct_business_settings_guard');
   await db.query(`WITH c AS (SELECT (now() AT TIME ZONE 'Africa/Cairo')::time t)
    UPDATE public.branch_settings bs SET business_day_start=c.t+(time '24:00'-c.t)/2,
     business_day_end=c.t+(time '24:00'-c.t)/4 FROM c WHERE bs.branch_id=$1`,[ids.branchA]);
   if(syntheticCorruption)await db.query('ALTER TABLE public.branch_settings ENABLE TRIGGER fiscal_direct_business_settings_guard');
   await db.query(`UPDATE public.business_day_state s SET business_date=$2,
    started_at=($2::date+(SELECT business_day_start FROM public.branch_settings WHERE branch_id=$1)) AT TIME ZONE 'Africa/Cairo'
    WHERE s.branch_id=$1`,[ids.branchA,through]);
   expect((await db.query<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[org,ids.branchA])).rows[0].d).toBe(through);
  }
  await db.query('SAVEPOINT date_conflict');
  try{await overnight();expect(await receive(100,oldCash)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_CUSTOMER_POSTING_DATE_CONFLICT'});}
  finally{await db.query('ROLLBACK TO SAVEPOINT date_conflict');await db.query('RELEASE SAVEPOINT date_conflict');}
  expect(await state()).toEqual(before);expect(await revision()).toBe(0);
  // Trusted synthetic prospective metadata only; #749 tests the actual
  // owner confirmation separately. Old receivables remain payable.
  const request=randomUUID(),capture=randomUUID(),receipt=randomUUID();
  const oldDigest=(await db.query<{d:string}>('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose])).rows[0].d;
  const boundary={[ids.branchA]:{daily_close_id:oldClose,digest:oldDigest,window_start:bounds.start,window_end:bounds.cutoff,confirmed_new_start:day}};
  await db.query("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[capture,org,request,ids.users.owner,through,{[ids.branchA]:0},boundary]);
  await db.query("INSERT INTO private.fiscal_prospective_receipt(id,organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}','{}')",[receipt,org,capture,request,ids.users.owner,through,{[ids.branchA]:0},boundary]);
  async function proj(id=oldCash,actor=ids.users.owner,branch=ids.branchA){
   await db.query("SELECT set_config('app.user_id',$1,true)",[actor]);
   const result=(await db.query<{r:Record<string,unknown>}>('SELECT private.fiscal_prospective_employee_ar_invoice_projection($1,$2,$3) r',[org,branch,id])).rows[0].r;
   await db.query('RESET app.user_id');return result;
  }
  expect(await proj()).toMatchObject({success:false,error:'FISCAL_AR_OPENING_UNASSESSED'});
  expect(await proj(oldCash,ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_AR_ACCESS_REQUIRED'});
  expect(await proj(oldCash,ids.users.owner,ids.branchB)).toMatchObject({success:false,error:'FISCAL_AR_ACCESS_REQUIRED'});
  await db.query(`INSERT INTO private.fiscal_prospective_employee_ar_opening_evidence(receipt_id,branch_id,sale_id,sale_at_cutoff,original_journal_id,original_journal_digest,original_lines_digest,ar_account_id)
   SELECT $1,s.branch_id,s.id,to_jsonb(s),j.id,md5(to_jsonb(j)::text),(SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id),public.resolve_account_key(s.branch_id,'ar')
   FROM public.sales s JOIN public.journal_entries j ON j.reference_type='sale' AND j.reference_id=s.id AND j.branch_id=s.branch_id WHERE s.id=$2`,[receipt,oldCash]);
  const opening=await proj();
  expect(opening,JSON.stringify({opening,sale:(await db.query("SELECT id,customer_id,status,payment_method,total,refunded_amount,paid_amount FROM public.sales WHERE id=$1",[oldCash])).rows,lines:(await db.query("SELECT l.account_id,l.customer_id,l.debit,l.credit,public.resolve_account_key(j.branch_id,'ar') ar FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.reference_type='sale' AND j.reference_id=$1",[oldCash])).rows,payments:(await db.query("SELECT sale_id,amount,payment_method FROM public.customer_payments WHERE branch_id=$1 AND customer_id=$2",[ids.branchA,employeeCustomer])).rows})).toMatchObject({success:true,ready:false,historically_certified:false,selected_employee_invoice_only:true,opening_mode:'carried_known',new_opening_due:100,new_receipt:0,new_ending_due:100,old_observed_due:100,old_boundary_digest:oldDigest});
  expect(await proj(oldBank)).toMatchObject({success:false,error:'FISCAL_AR_OPENING_UNASSESSED'});
  // A real aggregate row of the same shape as the RLS fixture must make the
  // selected report refuse; do not weaken the guard to fit contaminated seed data.
  await db.query('SAVEPOINT aggregate_source');
  try{
   await db.query("INSERT INTO public.customer_payments(customer_id,branch_id,amount,payment_method,reference_number) VALUES($1,$2,10,'cash',$3)",[employeeCustomer,ids.branchA,'QA-UNBOUND-'+randomUUID()]);
   expect(await proj()).toMatchObject({success:false,error:'FISCAL_AR_MOVEMENT_UNSUPPORTED'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT aggregate_source');await db.query('RELEASE SAVEPOINT aggregate_source');}
  expect(await proj()).toEqual(opening);
  await db.query('SAVEPOINT immutable_opening');
  try{await expect(db.query("UPDATE private.fiscal_prospective_employee_ar_opening_evidence SET sale_at_cutoff='{}' WHERE receipt_id=$1",[receipt])).rejects.toThrow();}
  finally{await db.query('ROLLBACK TO SAVEPOINT immutable_opening');await db.query('RELEASE SAVEPOINT immutable_opening');}
  expect(await proj()).toEqual(opening);
  await db.query('SAVEPOINT unbound_payment');
  try{
   await db.query("CREATE OR REPLACE FUNCTION private.fiscal_customer_full_receipt_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT false $qa$");
   expect(await receive(100,oldCash)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_UNBOUND_WRITER_AFTER_RECEIPT'});
   expect(await proj()).toEqual(opening);expect(await state()).toEqual(before);
   await db.query("INSERT INTO public.customer_payments(customer_id,branch_id,sale_id,amount,payment_method,reference_number) VALUES($1,$2,$3,100,'cash',$4)",[employeeCustomer,ids.branchA,oldCash,'QA-UNBOUND-'+randomUUID()]);
   expect(await proj()).toMatchObject({success:false,error:'FISCAL_AR_RECEIPT_SOURCE_UNVERIFIED'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT unbound_payment');await db.query('RELEASE SAVEPOINT unbound_payment');}
  expect(await proj()).toEqual(opening);
  await db.query('SAVEPOINT direct_settings_refusal');
  try{await expect(overnight()).rejects.toThrow(/FISCAL_BUSINESS_DAY_CONFIG_VERSION_REQUIRED/);}
  finally{await db.query('ROLLBACK TO SAVEPOINT direct_settings_refusal');await db.query('RELEASE SAVEPOINT direct_settings_refusal');}
  // In a rollback-only corrupt-source fixture, also prove the independent
  // canonical writer refuses an old date even if the settings guard were bypassed.
  await db.query('SAVEPOINT frozen_effective_date');
  try{await overnight(true);expect(await proj()).toMatchObject({success:false,error:'FISCAL_AR_POSTING_DATE_CONFLICT'});expect(await receive(100,oldCash)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_PROSPECTIVE_PERIOD_FROZEN'});}
  finally{await db.query('ROLLBACK TO SAVEPOINT frozen_effective_date');await db.query('RELEASE SAVEPOINT frozen_effective_date');}
  await db.query('SAVEPOINT unknown_date');
  try{await db.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[ids.branchA]);expect(await receive(100,oldCash)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_EFFECTIVE_DATE_UNKNOWN'});}
  finally{await db.query('ROLLBACK TO SAVEPOINT unknown_date');await db.query('RELEASE SAVEPOINT unknown_date');}

  const allowed=await runAsPersist(db,ids.users.warehouse_manager,"SELECT public.can_permission('sales.payment.receive') allowed");
  expect(allowed.error).toBeUndefined();expect(allowed.rows[0]).toEqual({allowed:false});
  expect(await receive(100,oldCash,'cash',ids.users.warehouse_manager)).toMatchObject({success:false,error:'NOT_ALLOWED'});
  expect(await receive(30,oldCash)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_CUSTOMER_FULL_RECEIPT_REQUIRED'});
  expect(await receive(100,null)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_CUSTOMER_RECEIPT_SCOPE_UNSUPPORTED'});
  expect(await state()).toEqual(before);expect(await revision()).toBe(0);
  await db.query('SAVEPOINT terminal_fault');
  try{
   await db.query(`CREATE FUNCTION private.qa_customer_full_fault() RETURNS trigger LANGUAGE plpgsql AS $q$
      BEGIN RAISE EXCEPTION 'QA_CUSTOMER_FULL_TOUCH_FAILED';END;$q$;
      CREATE TRIGGER qa_customer_full_fault BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_customer_full_fault();`);
   expect(await receive(100,oldCash)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_CUSTOMER_FULL_TOUCH_FAILED'});
   expect(await state()).toEqual(before);expect(await revision()).toBe(0);
   expect((await db.query('SELECT payment_id FROM private.fiscal_customer_full_receipt_source WHERE branch_id=$1',[ids.branchA])).rows).toHaveLength(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT terminal_fault');await db.query('RELEASE SAVEPOINT terminal_fault');}
  await db.query('SAVEPOINT pending_receipt');
  try{expect(await receive(100,oldCash)).toMatchObject({success:true,unapplied:0});expect(await revision()).toBe(1);}
  finally{await db.query('ROLLBACK TO SAVEPOINT pending_receipt');await db.query('RELEASE SAVEPOINT pending_receipt');}
  expect(await state()).toEqual(before);expect(await revision()).toBe(0);
  const cashPayment=await receive(100,oldCash);expect(cashPayment,JSON.stringify(cashPayment)).toMatchObject({success:true,unapplied:0});expect(await revision()).toBe(1);
  const afterProjection=await proj();
  expect(afterProjection).toMatchObject({success:true,ready:false,new_opening_due:100,new_receipt:100,new_ending_due:0,old_observed_due:100,old_boundary_digest:oldDigest,old_sale_digest:opening.old_sale_digest,payment_id:cashPayment.payment_id,payment_journal_id:expect.any(String)});
  expect(await receive(100,oldCash)).toMatchObject({success:false,error:'PAYMENT_EXCEEDS_INVOICE'});expect(await revision()).toBe(1);
  const bankPayment=await receive(100,oldBank,'card');expect(bankPayment,JSON.stringify(bankPayment)).toMatchObject({success:true,unapplied:0});expect(await revision()).toBe(2);
  expect(await proj()).toEqual(afterProjection);
  for(const [r,id,amount,method] of [[cashPayment,oldCash,100,'cash'],[bankPayment,oldBank,100,'card']] as const){
   const actual=(await db.query(`SELECT p.id payment_id,p.sale_id,p.amount::float8 amount,p.payment_method,j.id journal_id,j.entry_date::text d,s.paid_amount::float8 paid
    FROM public.customer_payments p JOIN public.sales s ON s.id=p.sale_id
    JOIN public.journal_entries j ON j.reference_type='payment' AND j.reference_id=p.id WHERE p.id=$1`,[r.payment_id])).rows;
   expect(actual).toEqual([{payment_id:r.payment_id,sale_id:id,amount,payment_method:method,journal_id:expect.any(String),d:day,paid:amount}]);
   expect((await db.query('SELECT payment_id,journal_id,branch_id,customer_id,sale_id,effective_date::text effective_date,amount::float8 amount,payment_method,paid_before::float8 paid_before,paid_after::float8 paid_after FROM private.fiscal_customer_full_receipt_source WHERE payment_id=$1',[r.payment_id])).rows).toEqual([{payment_id:r.payment_id,journal_id:actual[0].journal_id,branch_id:ids.branchA,customer_id:employeeCustomer,sale_id:id,effective_date:day,amount,payment_method:method,paid_before:0,paid_after:amount}]);
   expect((await db.query('SELECT sum(debit)::float8 debit,sum(credit)::float8 credit FROM public.journal_entry_lines WHERE journal_entry_id=$1',[actual[0].journal_id])).rows).toEqual([{debit:amount,credit:amount}]);
  }
  expect((await db.query("SELECT to_jsonb(j) journal FROM public.journal_entries j WHERE branch_id=$1 AND reference_type='sale' AND reference_id=ANY($2::uuid[]) ORDER BY id",[ids.branchA,[oldCash,oldBank]])).rows).toEqual(originalJournals);
  expect((await db.query('SELECT to_jsonb(c) packet FROM public.daily_closes c WHERE id=$1',[oldClose])).rows).toEqual(frozen);
  expect(await revision(ids.branchB)).toBe(0);expect((await state()).other).toBe(before.other);
  expect((await db.query('SELECT sealed_through FROM private.fiscal_period_registry WHERE branch_id=$1',[ids.branchA])).rows[0].sealed_through).toBeNull();
 },30000);
});
