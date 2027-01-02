/** Native rollback-only selected AP projection with actual staged supplier settlement. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success?:boolean;error?:string;detail?:string;payment_id?:string;treasury_transaction_id?:string;purchase_id?:string;unapplied?:number};
describe.skipIf(!local)('inactive prospective selected AP invoice projection',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',otherOrg='',supplier='',cash='',raw='';
 const oldStamp='2025-12-30T12:00:00Z',oldDate='2025-12-30';
 async function invoke(actor:string,query:string,params:unknown[]){
  const r=await runAsPersist(db,actor,query,params);expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 async function pay(amount:number,account:string,purchase:string|null,actor=ids.users.super_admin){
  return invoke(actor,'SELECT public.pay_supplier_from_treasury($1,$2,$3,$4,$5,$6) result',[supplier,ids.branchA,amount,account,purchase,'QA actual carried supplier settlement']);
 }
 async function purchase(amount:number){
  const res=await invoke(ids.users.super_admin,"SELECT public.process_purchase($1,$2,$3,$4,$5,0,0,$5,0,'credit','completed',NULL,$6::jsonb) result",
   ['QA-OLD-AP-'+randomUUID(),supplier,ids.branchA,ids.whA,amount,JSON.stringify([{raw_material_id:raw,unit_name:'kg',quantity:1,unit_cost:amount}])]);
  expect(res,JSON.stringify(res)).toMatchObject({success:true});const id=res.purchase_id!;
  // Explicit synthetic historical source fixture from actual posted invoice.
  // No production or real invoice/history data is touched.
  await db.query('UPDATE public.purchases SET created_at=$2 WHERE id=$1',[id,oldStamp]);
  await db.query('UPDATE public.purchase_items SET created_at=$2 WHERE purchase_id=$1',[id,oldStamp]);
  await db.query("UPDATE public.inventory_ledger SET created_at=$2 WHERE reference_type='purchase' AND reference_id=$1",[id,oldStamp]);
  await db.query("UPDATE public.raw_material_batches SET created_at=$2 WHERE source_type='purchase' AND source_id=$1",[id,oldStamp]);
  await db.query("UPDATE public.journal_entry_lines SET created_at=$2 WHERE journal_entry_id IN(SELECT id FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=$1)",[id,oldStamp]);
  await db.query("UPDATE public.journal_entries SET created_at=$2,entry_date=$3 WHERE reference_type='purchase' AND reference_id=$1",[id,oldStamp,oldDate]);
  return id;
 }
 async function revision(branch=ids.branchA){
  return Number((await db.query<{n:string}>('SELECT evidence_revision::text n FROM private.fiscal_period_registry WHERE branch_id=$1',[branch])).rows[0].n);
 }
 async function paid(id:string){
  return Number((await db.query<{n:string}>('SELECT paid_amount::text n FROM public.purchases WHERE id=$1',[id])).rows[0].n);
 }
 async function state(){
  return (await db.query(`SELECT
   (SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY id)::text) FROM public.purchases p WHERE branch_id=$1) purchases,
   (SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY id)::text) FROM public.supplier_payments p WHERE branch_id=$1) payments,
   (SELECT md5(jsonb_agg(to_jsonb(a) ORDER BY id)::text) FROM public.supplier_payment_allocations a WHERE branch_id=$1) allocations,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.treasury_transactions t WHERE branch_id=$1) treasury,
   (SELECT md5(jsonb_agg(to_jsonb(j) ORDER BY id)::text) FROM public.journal_entries j WHERE branch_id=$1) journals,
   (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.branch_id=$1) lines,
   (SELECT md5(jsonb_agg(to_jsonb(a) ORDER BY id)::text) FROM public.audit_log a WHERE branch_id=$1) audit,
   (SELECT md5(jsonb_agg(to_jsonb(c) ORDER BY id)::text) FROM public.daily_closes c WHERE branch_id=$1) saved,
   (SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY id)::text) FROM public.purchases p WHERE branch_id=$2) other`,[ids.branchA,ids.branchB])).rows[0];
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  otherOrg=(await db.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchB])).rows[0].organization_id;
  supplier=randomUUID();raw=randomUUID();const unit=randomUUID();
  await db.query('INSERT INTO public.suppliers(id,name,branch_id) VALUES($1,$2,$3)',[supplier,'QA old supplier',ids.branchA]);
  await db.query("INSERT INTO public.units(id,code,name,symbol,is_active) VALUES($1,$2,'QA Gram','g',true)",[unit,'QA-G-'+unit]);
  await db.query("INSERT INTO public.raw_materials(id,code,name,unit_id,min_stock,default_cost,is_active,branch_id) VALUES($1,$2,'QA old AP raw',$3,0,0,true,$4)",[raw,'QA-RAW-'+raw,unit,ids.branchA]);
  await db.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[ids.whA,ids.branchA]);
  await db.query('UPDATE public.settings SET tax_enabled=false');
  cash=(await db.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[ids.branchA])).rows[0].id;
  expect(await invoke(ids.users.super_admin,'SELECT public.process_treasury_deposit($1,$2,$3,$4) result',[ids.branchA,cash,300,'QA legitimate funding'])).toMatchObject({success:true});
  expect(await invoke(ids.users.super_admin,'SELECT public.process_treasury_deposit($1,$2,$3,$4) result',[ids.branchA,ids.treasuryBankA,200,'QA legitimate bank funding'])).toMatchObject({success:true});
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('preserves captured old invoice evidence and projects only the actual new full payment without mutating financial data',async ctx=>{
  if(!available)return ctx.skip();
  await db.query("SET LOCAL TIME ZONE 'Africa/Cairo'");
  const oldCash=await purchase(100),oldBank=await purchase(50);
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='owner'",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','suppliers.view'])]);
  const originalJournals=(await db.query("SELECT to_jsonb(j) journal FROM public.journal_entries j WHERE branch_id=$1 AND reference_type='purchase' AND reference_id=ANY($2::uuid[]) ORDER BY id",[ids.branchA,[oldCash,oldBank]])).rows;
  expect(originalJournals).toHaveLength(2);
  const day=(await db.query<{d:string}>('SELECT CURRENT_DATE::text d')).rows[0].d;
  const through=(await db.query<{d:string}>('SELECT ($1::date-1)::text d',[day])).rows[0].d;
  await db.query("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time','00:00','00:00') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[ids.branchA]);
  await db.query("INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,$2::date::timestamp AT TIME ZONE 'Africa/Cairo') ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at",[ids.branchA,day]);
  await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0),($4,$5,$3,0)',[ids.branchA,org,oldDate,ids.branchB,otherOrg]);
  expect((await db.query<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[org,ids.branchA])).rows[0].d).toBe(day);
  const bounds=(await db.query<{start:Date;cutoff:Date}>("SELECT ($2::date::timestamp AT TIME ZONE 'Africa/Cairo') start,private.business_day_fixed_cutoff($1,$2) cutoff",[ids.branchA,through])).rows[0];
  const oldPacket={business_day_mode:'fixed_time',window_start:bounds.start,window_end:bounds.cutoff,cash_after_outflows:0,qa_carried_supplier_debts:{cash:oldCash,bank:oldBank,total:150}};
  const oldClose=(await db.query<{id:string}>("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,$2,'closed',$3,$3,$4) RETURNING id",[ids.branchA,through,bounds.cutoff,oldPacket])).rows[0].id;
  const frozen=(await db.query('SELECT to_jsonb(c) packet FROM public.daily_closes c WHERE id=$1',[oldClose])).rows;
  const before=await state();
  expect((await db.query<{ready:boolean}>('SELECT private.fiscal_supplier_full_settlement_ready($1) ready',[org])).rows[0].ready).toBe(false);
  await db.query('SAVEPOINT inactive_actual');
  try{expect(await pay(100,cash,oldCash)).toMatchObject({success:true,unapplied:0});expect(await paid(oldCash)).toBe(100);}
  finally{await db.query('ROLLBACK TO SAVEPOINT inactive_actual');await db.query('RELEASE SAVEPOINT inactive_actual');}
  expect(await state()).toEqual(before);expect(await revision()).toBe(0);
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_supplier_full_settlement_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  // Real current time belongs to yesterday's work date under this alternate
  // synthetic overnight configuration, but actual canonical CURRENT_DATE
  // would post today's journal. The stage must refuse, not change either date.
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
  try{await overnight();expect(await pay(100,cash,oldCash)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_SUPPLIER_POSTING_DATE_CONFLICT'});}
  finally{await db.query('ROLLBACK TO SAVEPOINT date_conflict');await db.query('RELEASE SAVEPOINT date_conflict');}
  expect(await state()).toEqual(before);expect(await revision()).toBe(0);
  // Trusted synthetic prospective metadata only; #749 tests the actual
  // owner confirmation separately. The old purchase date must remain payable.
  const request=randomUUID(),capture=randomUUID(),receipt=randomUUID();
  const oldDigest=(await db.query<{d:string}>('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose])).rows[0].d;
  const boundary={[ids.branchA]:{daily_close_id:oldClose,digest:oldDigest,window_start:bounds.start,window_end:bounds.cutoff,confirmed_new_start:day}};
  await db.query("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[capture,org,request,ids.users.owner,through,{[ids.branchA]:0},boundary]);
  await db.query("INSERT INTO private.fiscal_prospective_receipt(id,organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}','{}')",[receipt,org,capture,request,ids.users.owner,through,{[ids.branchA]:0},boundary]);
  async function proj(id=oldCash,actor=ids.users.owner,branch=ids.branchA){
   await db.query("SELECT set_config('app.user_id',$1,true)",[actor]);
   try{return (await db.query<{r:Record<string,unknown>}>('SELECT private.fiscal_prospective_ap_invoice_projection($1,$2,$3) r',[org,branch,id])).rows[0].r;}
   finally{await db.query('RESET app.user_id');}
  }
  expect(await proj()).toMatchObject({success:false,error:'FISCAL_AP_OPENING_UNASSESSED'});
  expect(await proj(oldCash,ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_AP_ACCESS_REQUIRED'});
  expect(await proj(oldCash,ids.users.owner,ids.branchB)).toMatchObject({success:false,error:'FISCAL_AP_ACCESS_REQUIRED'});
  // Synthetic assessed immutable opening evidence at the prior boundary. The
  // trustworthy production materializer does not yet exist, so no public caller.
  await db.query('INSERT INTO private.fiscal_prospective_ap_opening_evidence(receipt_id,branch_id,purchase_id,invoice_at_cutoff,original_journal_id,original_journal_digest,original_lines_digest,ap_account_id) SELECT $1,p.branch_id,p.id,to_jsonb(p),j.id,md5(to_jsonb(j)::text),(SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id),public.resolve_account_key(p.branch_id,\'ap\') FROM public.purchases p JOIN public.journal_entries j ON j.reference_type=\'purchase\' AND j.reference_id=p.id AND j.branch_id=p.branch_id WHERE p.id=$2',[receipt,oldCash]);
  const opening=await proj();
  expect(opening).toMatchObject({success:true,ready:false,selected_invoice_only:true,historically_certified:false,opening_mode:'carried_known',new_opening_due:100,new_payment:0,new_ending_due:100,old_observed_due:100,old_boundary_digest:oldDigest});
  expect(await proj(oldBank)).toMatchObject({success:false,error:'FISCAL_AP_OPENING_UNASSESSED'});
  await db.query('SAVEPOINT immutable_opening');
  try{await expect(db.query("UPDATE private.fiscal_prospective_ap_opening_evidence SET invoice_at_cutoff='{}' WHERE receipt_id=$1",[receipt])).rejects.toThrow();}
  finally{await db.query('ROLLBACK TO SAVEPOINT immutable_opening');await db.query('RELEASE SAVEPOINT immutable_opening');}
  expect(await proj()).toEqual(opening);
  await db.query('SAVEPOINT unbound_payment');
  try{
   await db.query("CREATE OR REPLACE FUNCTION private.fiscal_supplier_full_settlement_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT false $qa$");
   expect(await pay(100,cash,oldCash)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_UNBOUND_WRITER_AFTER_RECEIPT'});
   expect(await proj()).toEqual(opening);expect(await state()).toEqual(before);
   // Disposable malformed source (not a canonical post) proves the reader
   // still refuses an unbound linked payment if imported/corrupted.
   await db.query("INSERT INTO public.supplier_payments(supplier_id,branch_id,purchase_id,amount,payment_method,reference_number) VALUES($1,$2,$3,100,'cash',$4)",[supplier,ids.branchA,oldCash,'QA-UNBOUND-'+randomUUID()]);
   expect(await proj()).toMatchObject({success:false,error:'FISCAL_AP_PAYMENT_SOURCE_UNVERIFIED'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT unbound_payment');await db.query('RELEASE SAVEPOINT unbound_payment');}
  expect(await proj()).toEqual(opening);
  await db.query('SAVEPOINT direct_settings_refusal');
  try{await expect(overnight()).rejects.toThrow(/FISCAL_BUSINESS_DAY_CONFIG_VERSION_REQUIRED/);}
  finally{await db.query('ROLLBACK TO SAVEPOINT direct_settings_refusal');await db.query('RELEASE SAVEPOINT direct_settings_refusal');}
  // In a rollback-only corrupt-source fixture, also prove the independent
  // canonical writer refuses an old date even if the settings guard were bypassed.
  await db.query('SAVEPOINT frozen_effective_date');
  try{await overnight(true);expect(await proj()).toMatchObject({success:false,error:'FISCAL_AP_POSTING_DATE_CONFLICT'});expect(await pay(100,cash,oldCash)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_PROSPECTIVE_PERIOD_FROZEN'});}
  finally{await db.query('ROLLBACK TO SAVEPOINT frozen_effective_date');await db.query('RELEASE SAVEPOINT frozen_effective_date');}
  await db.query('SAVEPOINT unknown_date');
  try{await db.query('DELETE FROM public.business_day_state WHERE branch_id=$1',[ids.branchA]);expect(await pay(100,cash,oldCash)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_EFFECTIVE_DATE_UNKNOWN'});}
  finally{await db.query('ROLLBACK TO SAVEPOINT unknown_date');await db.query('RELEASE SAVEPOINT unknown_date');}
  const unauthorized=await runAsPersist(db,ids.users.cashier,"SELECT public.can_permission('procurement.payment.create') allowed");
  expect(unauthorized.error).toBeUndefined();expect(unauthorized.rows[0]).toEqual({allowed:false});
  expect(await pay(100,cash,oldCash,ids.users.cashier)).toMatchObject({success:false,error:'NOT_ALLOWED'});
  expect(await pay(30,cash,oldCash)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_SUPPLIER_FULL_SETTLEMENT_REQUIRED'});
  expect(await state()).toEqual(before);expect(await revision()).toBe(0);expect(await paid(oldCash)).toBe(0);
  await db.query('SAVEPOINT terminal_fault');
  try{
   await db.query(`CREATE FUNCTION private.qa_supplier_full_fault() RETURNS trigger LANGUAGE plpgsql AS $q$
      BEGIN RAISE EXCEPTION 'QA_SUPPLIER_FULL_TOUCH_FAILED';END;$q$;
      CREATE TRIGGER qa_supplier_full_fault BEFORE UPDATE ON private.fiscal_period_registry FOR EACH ROW EXECUTE FUNCTION private.qa_supplier_full_fault();`);
   expect(await pay(100,cash,oldCash)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_SUPPLIER_FULL_TOUCH_FAILED'});
   expect(await state()).toEqual(before);expect(await revision()).toBe(0);expect(await paid(oldCash)).toBe(0);
   expect((await db.query('SELECT payment_id FROM private.fiscal_supplier_full_settlement_source WHERE branch_id=$1',[ids.branchA])).rows).toHaveLength(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT terminal_fault');await db.query('RELEASE SAVEPOINT terminal_fault');}
  // Separate actual requests in a rollback-only fixture; transaction-local
  // allocation trigger context is cleared between requests.
  await db.query('SAVEPOINT pending_payment');
  try{
   const tentative=await pay(100,cash,oldCash);expect(tentative,JSON.stringify(tentative)).toMatchObject({success:true,unapplied:0});expect(await paid(oldCash)).toBe(100);expect(await revision()).toBe(1);
  }finally{await db.query('ROLLBACK TO SAVEPOINT pending_payment');await db.query('RELEASE SAVEPOINT pending_payment');}
  expect(await state()).toEqual(before);expect(await revision()).toBe(0);expect(await paid(oldCash)).toBe(0);
  const cashPayment=await pay(100,cash,oldCash);expect(cashPayment,JSON.stringify(cashPayment)).toMatchObject({success:true,unapplied:0});expect(await revision()).toBe(1);expect(await paid(oldCash)).toBe(100);
  const afterProjection=await proj();
  expect(afterProjection).toMatchObject({success:true,ready:false,new_opening_due:100,new_payment:100,new_ending_due:0,old_observed_due:100,old_boundary_digest:oldDigest,old_invoice_digest:opening.old_invoice_digest,payment_id:cashPayment.payment_id,payment_journal_id:expect.any(String)});
  const repeat=await pay(100,cash,oldCash);expect(repeat).toMatchObject({success:false,error:'PAYMENT_EXCEEDS_INVOICE'});expect(await revision()).toBe(1);
  const bankPayment=await pay(50,ids.treasuryBankA,oldBank);expect(bankPayment,JSON.stringify(bankPayment)).toMatchObject({success:true,unapplied:0});expect(await revision()).toBe(2);expect(await paid(oldBank)).toBe(50);
  expect(await proj()).toEqual(afterProjection);
  for(const [r,id,account,amount,method] of [[cashPayment,oldCash,cash,100,'cash'],[bankPayment,oldBank,ids.treasuryBankA,50,'transfer']] as const){
   const actual=(await db.query(`SELECT p.id payment_id,p.purchase_id,p.amount::float8 amount,p.payment_method,p.treasury_transaction_id,
    t.from_account_id,t.amount::float8 withdrawal,j.id journal_id,j.entry_date::text d,public._supplier_payment_net_allocated(p.id)::float8 allocated
    FROM public.supplier_payments p JOIN public.treasury_transactions t ON t.id=p.treasury_transaction_id
    JOIN public.journal_entries j ON j.reference_type='supplier_payment' AND j.reference_id=p.id WHERE p.id=$1`,[r.payment_id])).rows;
   expect(actual).toEqual([{payment_id:r.payment_id,purchase_id:id,amount,payment_method:method,treasury_transaction_id:r.treasury_transaction_id,from_account_id:account,withdrawal:amount,journal_id:expect.any(String),d:day,allocated:amount}]);
   expect((await db.query('SELECT payment_id,treasury_transaction_id,journal_id,branch_id,purchase_id,treasury_account_id,effective_date::text effective_date,amount::float8 amount,payment_method,paid_before::float8 paid_before,paid_after::float8 paid_after FROM private.fiscal_supplier_full_settlement_source WHERE payment_id=$1',[r.payment_id])).rows).toEqual([{payment_id:r.payment_id,treasury_transaction_id:r.treasury_transaction_id,journal_id:actual[0].journal_id,branch_id:ids.branchA,purchase_id:id,treasury_account_id:account,effective_date:day,amount,payment_method:method,paid_before:0,paid_after:amount}]);
   expect((await db.query('SELECT sum(debit)::float8 debit,sum(credit)::float8 credit FROM public.journal_entry_lines WHERE journal_entry_id=$1',[actual[0].journal_id])).rows).toEqual([{debit:amount,credit:amount}]);
  }
  expect((await db.query("SELECT to_jsonb(j) journal FROM public.journal_entries j WHERE branch_id=$1 AND reference_type='purchase' AND reference_id=ANY($2::uuid[]) ORDER BY id",[ids.branchA,[oldCash,oldBank]])).rows).toEqual(originalJournals);
  expect((await db.query('SELECT to_jsonb(c) packet FROM public.daily_closes c WHERE id=$1',[oldClose])).rows).toEqual(frozen);
  expect(await revision(ids.branchB)).toBe(0);expect((await state()).other).toBe(before.other);
  expect((await db.query('SELECT sealed_through FROM private.fiscal_period_registry WHERE branch_id=$1',[ids.branchA])).rows[0].sealed_through).toBeNull();
 },30000);
});
