/** Native, owned disposable DB only: recorded treasury anchor and actual funding manifest.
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
type Result={success?:boolean;error?:string;detail?:string;capture_id?:string;receipt_id?:string;replay?:boolean;shift_id?:string;sale_id?:string;daily_close_id?:string;historically_certified?:boolean;transaction_id?:string;source_digest?:string};
describe.skipIf(!enabled)('private recorded-account anchor and actual treasury movement source manifest',()=>{
 let control:pg.Client,a:pg.Client,b:pg.Client,observer:pg.Client,ids:RlsIds;
 const database='qa_recorded_treasury_anchor_'+randomUUID().replace(/-/g,'');
 let created=false,org='',otherOrg='';
 const product=randomUUID(),unit=randomUUID(),cashAccount=randomUUID(),bankAccount=randomUUID(),idleAccount=randomUUID(),unknownAccount=randomUUID();
 const cashGl=randomUUID(),bankGl=randomUUID(),idleGl=randomUUID(),unknownGl=randomUUID(),anchorRequest=randomUUID();
 let cashAnchor='',bankAnchor='',idleAnchor='';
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
  if(!/^qa_recorded_treasury_anchor_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
  control=openDb(originalUrl);await control.connect();await control.query('CREATE DATABASE "'+database+'"');created=true;
  const url=new URL(originalUrl);url.pathname='/'+database;const dbUrl=url.toString();
  const migrate=(args:string[])=>execFileSync(process.execPath,['scripts/db/apply-migration.js',...args],{env:{...process.env,SUPABASE_DB_URL:dbUrl},encoding:'utf8',maxBuffer:20*1024*1024});
  migrate(['--file','supabase/ci/stub_auth.sql']);migrate(['--dir','supabase/migrations']);
  for(const path of ['supabase/ci/disable_subscription_guard.sql','supabase/ci/seed_raw_material_branch.sql','supabase/ci/permission_first_role_fixture.sql'])migrate(['--file',path]);
  a=openDb(dbUrl);b=openDb(dbUrl);observer=openDb(dbUrl);for(const db of [a,b,observer]){await db.connect();await db.query("SET TIME ZONE 'Africa/Cairo'");}
  await observer.query('BEGIN');ids=await seedRlsFixture(observer);expect(await canImpersonate(observer)).toBe(true);
  org=(await observer.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  otherOrg=(await observer.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchB])).rows[0].organization_id;
  await observer.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','branch_manager','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','accounting.treasury.transfer'])]);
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
  // Fresh isolated recorded-account configuration; deliberately not the
  // operational cashier GL. Native money transactions below are not fabricated.
  for(const [id,gl,kind,type,opening] of [[cashAccount,cashGl,'branch_cash','cash',0],[bankAccount,bankGl,'bank','bank',0],
    [idleAccount,idleGl,'branch_cash','cash',0],[unknownAccount,unknownGl,'bank','bank',30]] as const){
   await observer.query("INSERT INTO public.chart_of_accounts(id,branch_id,code,name,account_type,is_active) VALUES($1,$2,$3,$4,'asset',true)",[gl,ids.branchA,'QA-GL-'+gl,'QA selected asset']);
   await observer.query("INSERT INTO public.treasury_accounts(id,branch_id,organization_id,account_id,account_type,account_name,scope,kind,is_primary,is_active,opening_balance) VALUES($1,$2,$3,$4,$5,'QA recorded test account','branch',$6,false,true,$7)",[id,ids.branchA,org,gl,type,kind,opening]);
  }
  await observer.query('COMMIT');
  const anchor=async(db:pg.Client,accounts:string[],who=ids.users.owner)=>actor(db,who,'SELECT private.fiscal_observe_empty_recorded_treasury_anchor($1,$2,$3,$4) r',[org,ids.branchA,anchorRequest,accounts]);
  await a.query('BEGIN');expect(await anchor(a,[unknownAccount])).toMatchObject({success:false,error:'FISCAL_RECORDED_TREASURY_UNASSESSED_OPENING'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await anchor(a,[cashAccount],ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_RECORDED_TREASURY_OWNER_REQUIRED'});await a.query('ROLLBACK');
  await a.query('BEGIN');const anchored=await anchor(a,[cashAccount,bankAccount,idleAccount]);
  expect(anchored,JSON.stringify(anchored)).toMatchObject({success:true,ready:false,recorded_only:true,physical_holdings_verified:false,opening_assessments_created:false});await a.query('COMMIT');
  for(const row of (await observer.query<{id:string;account_id:string}>('SELECT id,account_id FROM private.fiscal_recorded_treasury_anchor WHERE request_id=$1',[anchorRequest])).rows){
   if(row.account_id===cashAccount)cashAnchor=row.id;else if(row.account_id===bankAccount)bankAnchor=row.id;else if(row.account_id===idleAccount)idleAnchor=row.id;
  }
  expect([cashAnchor,bankAnchor,idleAnchor].every(Boolean)).toBe(true);
  for(const [kind,account,amount] of [['deposit',cashAccount,100],['withdrawal',cashAccount,20],['deposit',bankAccount,50],['withdrawal',bankAccount,10]] as const){
   await a.query('BEGIN');const movement=await operation(a,ids.users.super_admin,kind==='deposit'?'SELECT public.process_treasury_deposit($1,$2,$3,$4) r':'SELECT public.process_treasury_withdrawal($1,$2,$3,$4) r',[ids.branchA,account,amount,'QA actual recorded source']);
   expect(movement,JSON.stringify(movement)).toMatchObject({success:true,transaction_id:expect.any(String)});await a.query('COMMIT');
  }
  await a.query('BEGIN');const transfer=await operation(a,ids.users.super_admin,'SELECT public.process_treasury_transfer_v2($1,$2,30,$3) r',[cashAccount,bankAccount,'QA actual paired bank transfer']);
  expect(transfer,JSON.stringify(transfer)).toMatchObject({success:true});await a.query('COMMIT');
  // No reanchor after any recorded movement; no retrospective zero inference.
  await a.query('BEGIN');expect(await anchor(a,[cashAccount])).toMatchObject({success:false,error:'FISCAL_RECORDED_TREASURY_UNASSESSED_OPENING'});await a.query('ROLLBACK');
  // Actually close the prior synthetic probe shift under original inactive path.
  // A real later configured nominal start excludes seeded probe rows; no prior
  // timestamp is rewritten or fabricated.
  await a.query('BEGIN');expect(await operation(a,ids.users.cashier,"SELECT public.close_shift($1,0,'QA prior probe close') r",[ids.shiftA])).toMatchObject({success:true});await a.query('COMMIT');
 },180000);
 afterAll(async()=>{
  for(const db of [a,b,observer])if(db){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});}
  if(control){if(created)await control.query('DROP DATABASE "'+database+'" WITH (FORCE)');await control.end();}
 },30000);
 it('materializes selected recorded treasury source chain after actual final pin, not physical or opening certification',async()=>{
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
  const pin=async(db:pg.Client)=>actor(db,ids.users.owner,'SELECT private.fiscal_materialize_prospective_final_day_pin($1,$2,$3) r',[org,cap,{[ids.branchA]:4}]);
  await observer.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))+0.15)::float8)',[times.cutoff]);
  await a.query('BEGIN');const close=await operation(a,ids.users.super_admin,'SELECT public.day_close($1,$2::date) r',[ids.branchA,day]);expect(close,JSON.stringify(close)).toMatchObject({success:true,already_closed:false});await a.query('COMMIT');
  expect(await rev()).toBe(4);
  expect((await observer.query('SELECT business_date::text d FROM public.business_day_state WHERE branch_id=$1',[ids.branchA])).rows[0].d).toBe(next);
  const materialize=async(db:pg.Client,anchors=[cashAnchor,bankAnchor],who=ids.users.owner,revision=4)=>
   actor(db,who,'SELECT private.fiscal_materialize_recorded_treasury_cutoff_manifest($1,$2,$3,$4,$5) r',[org,cap,ids.branchA,{[ids.branchA]:revision},anchors]);
  const count=async()=> (await observer.query<{n:number}>('SELECT count(*)::int n FROM private.fiscal_recorded_treasury_cutoff_manifest WHERE capture_id=$1',[cap])).rows[0].n;
  await a.query('BEGIN');expect(await materialize(a)).toMatchObject({success:false,error:'FISCAL_RECORDED_TREASURY_FINAL_PIN_REQUIRED'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await pin(a)).toMatchObject({success:true,new_pins:1,ready:false});await a.query('COMMIT');
  const state=async()=> (await observer.query(`SELECT
   (SELECT md5(to_jsonb(c)::text) FROM public.daily_closes c WHERE id=$1) closed,
   (SELECT to_jsonb(s) FROM public.sales s WHERE id=$2) final_sale,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.treasury_accounts t WHERE branch_id=$3) accounts,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.treasury_transactions t WHERE branch_id=$3) treasury,
   (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.journal_entries t WHERE branch_id=$3) journals,
   (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.branch_id=$3) lines,
   (SELECT md5(jsonb_agg(to_jsonb(b) ORDER BY id)::text) FROM public.inventory_unit_batches b WHERE branch_id=$3) inventory`,[close.daily_close_id,oldSale,ids.branchA])).rows;
  const originals=await state();
  const native=(await observer.query(`SELECT t.id transaction_id,md5(to_jsonb(t)::text) transaction_digest,t.transaction_type,t.from_account_id,t.to_account_id,t.amount::float8 amount,
   j.id journal_id,md5(to_jsonb(j)::text) journal_digest,(SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id) lines_digest
   FROM public.treasury_transactions t JOIN public.journal_entries j ON j.reference_id=t.id AND j.reference_type=CASE t.transaction_type WHEN 'deposit' THEN 'treasury_deposit' WHEN 'withdrawal' THEN 'treasury_withdrawal' ELSE 'treasury_transfer' END
   WHERE t.from_account_id=ANY($1::uuid[]) OR t.to_account_id=ANY($1::uuid[]) ORDER BY t.created_at,t.id`,[[cashAccount,bankAccount]])).rows;
  expect(native).toHaveLength(5);
  const cashNative=native.filter(x=>x.from_account_id===cashAccount||x.to_account_id===cashAccount),bankNative=native.filter(x=>x.from_account_id===bankAccount||x.to_account_id===bankAccount);
  const observations=(await observer.query('SELECT account_id,md5(to_jsonb(a)::text) anchor_digest FROM private.fiscal_recorded_treasury_anchor a WHERE id=ANY($1::uuid[])',[[cashAnchor,bankAnchor]])).rows;
  const cashDigest=observations.find(x=>x.account_id===cashAccount).anchor_digest,bankDigest=observations.find(x=>x.account_id===bankAccount).anchor_digest;
  expect((await observer.query('SELECT account_id,sum(debit-credit)::float8 balance FROM public.journal_entry_lines WHERE account_id=ANY($1::uuid[]) GROUP BY account_id',[[cashGl,bankGl]])).rows)
   .toEqual(expect.arrayContaining([{account_id:cashGl,balance:50},{account_id:bankGl,balance:70}]));
  await a.query('BEGIN');expect(await materialize(a,[cashAnchor,bankAnchor],ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_RECORDED_TREASURY_OWNER_REQUIRED'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await materialize(a,[cashAnchor,bankAnchor],ids.users.owner,3)).toMatchObject({success:false,error:'FISCAL_RECORDED_TREASURY_STALE'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await materialize(a,[cashAnchor,bankAnchor,idleAnchor])).toMatchObject({success:false,error:'FISCAL_RECORDED_TREASURY_MOVEMENT_SOURCE_REQUIRED'});await a.query('ROLLBACK');
  await a.query('BEGIN');expect(await materialize(a,[cashAnchor])).toMatchObject({success:false,error:'FISCAL_RECORDED_TREASURY_TRANSFER_PAIR_REQUIRED'});await a.query('ROLLBACK');
  // Source event date must not be guessed from the closing report.
  await a.query('BEGIN');await a.query('UPDATE public.journal_entries SET entry_date=entry_date+1 WHERE id=$1',[cashNative[0].journal_id]);
  expect(await materialize(a)).toMatchObject({success:false,error:'FISCAL_RECORDED_TREASURY_JOURNAL_UNKNOWN'});await a.query('ROLLBACK');
  // Direct mutable opening change cannot become a new reporting opening.
  await a.query('BEGIN');await a.query('UPDATE public.treasury_accounts SET opening_balance=1000 WHERE id=$1',[cashAccount]);
  expect(await materialize(a)).toMatchObject({success:false,error:'FISCAL_RECORDED_TREASURY_ANCHOR_CHANGED'});await a.query('ROLLBACK');
  expect(await count()).toBe(0);expect(await state()).toEqual(originals);
  const expectMovements=(rows:typeof native,account:string)=>rows.map(x=>({transaction_id:x.transaction_id,transaction_digest:x.transaction_digest,kind:x.transaction_type,
    signed_effect:x.to_account_id===account?x.amount:-x.amount,journal_id:x.journal_id,journal_digest:x.journal_digest,lines_digest:x.lines_digest}));
  await a.query('BEGIN');const tentative=await materialize(a);
  expect(tentative,JSON.stringify({tentative,native})).toMatchObject({success:true,ready:false,recorded_only:true,selected_accounts_only:true,new_sources:2,
   accounts:[
    {account_id:cashAccount,gl_id:cashGl,account_type:'cash',anchor_digest:cashDigest,observed_empty_recorded_amount:0,known_recorded_balance_at_cutoff:50,
     recorded_movements:expectMovements(cashNative,cashAccount),cutoff_pin_id:close.daily_close_id,cutoff_pin_digest:originals[0].closed,
     historical_physical_opening:null,card_merchant_receivable:null,physical_cash_verified:false,bank_settlement_verified:false,new_reporting_opening_applied:false},
    {account_id:bankAccount,gl_id:bankGl,account_type:'bank',anchor_digest:bankDigest,observed_empty_recorded_amount:0,known_recorded_balance_at_cutoff:70,
     recorded_movements:expectMovements(bankNative,bankAccount),cutoff_pin_id:close.daily_close_id,cutoff_pin_digest:originals[0].closed,
     historical_physical_opening:null,card_merchant_receivable:null,physical_cash_verified:false,bank_settlement_verified:false,new_reporting_opening_applied:false}],
   whole_holdings_assessed:false,opening_assessments_created:false,receipt_created:false,physical_cash_verified:false,bank_settlement_verified:false,card_merchant_receivable:null,operational_holdings_changed:false});
  expect(await count()).toBe(0);await a.query('ROLLBACK');expect(await count()).toBe(0);
  await a.query('BEGIN');expect(await materialize(a)).toEqual(tentative);await a.query('COMMIT');expect(await count()).toBe(2);
  await a.query('BEGIN');expect(await materialize(a)).toMatchObject({success:true,new_sources:0});await a.query('COMMIT');expect(await count()).toBe(2);
  await a.query('BEGIN');await expect(a.query("UPDATE private.fiscal_recorded_treasury_cutoff_manifest SET source_manifest='{}' WHERE capture_id=$1",[cap])).rejects.toThrow();await a.query('ROLLBACK');
  await a.query('BEGIN');
  const review=async(digest:string|null=null,choices:unknown={})=>actor(a,ids.users.owner,'SELECT private.fiscal_preview_bound_opening_plan($1,$2,$3,$4,$5) r',[org,cap,{[ids.branchA]:4},digest,choices]);
  const plan=await review();
  expect(plan,JSON.stringify(plan)).toMatchObject({success:true,ready:false,whole_holdings_assessed:false,source_packet:{[ids.branchA]:{selected_recorded_treasury:expect.arrayContaining([
   expect.objectContaining({account_id:cashAccount,anchor_id:cashAnchor,digest:expect.any(String),evidence:expect.objectContaining({known_recorded_balance_at_cutoff:50})}),
   expect.objectContaining({account_id:bankAccount,anchor_id:bankAnchor,digest:expect.any(String),evidence:expect.objectContaining({known_recorded_balance_at_cutoff:70})})])}},
   proposals:{[ids.branchA]:{cash:{historical_amount:null,known_evidence_protected:true},bank:{historical_amount:null,known_evidence_protected:true}}}});
  expect(await review(plan.source_digest!,{[ids.branchA]:{bank:{mode:'default_zero_unverified',amount:0,reason:'Cannot erase known bank'}}})).toMatchObject({success:false,error:'FISCAL_OPENING_PLAN_CHOICE_CONFLICT',category:'bank'});
  expect(await review(plan.source_digest!,{[ids.branchA]:{bank:{mode:'carry_known',reason:'Preserve selected source record'}}})).toMatchObject({success:true,ready:false,opening_applied:false});
  await a.query('ROLLBACK');
  expect(await state()).toEqual(originals);expect(await qty()).toBe(9);expect(await rev()).toBe(4);expect(await receipts()).toBe(0);
  expect((await observer.query('SELECT count(*)::int n FROM private.fiscal_prospective_opening_evidence WHERE capture_id=$1',[cap])).rows[0].n).toBe(0);
  expect((await observer.query('SELECT sealed_through FROM private.fiscal_period_registry WHERE branch_id=$1',[ids.branchA])).rows[0].sealed_through).toBeNull();
  expect((await observer.query('SELECT private.fiscal_prospective_ready($1) ready',[org])).rows[0].ready).toBe(false);
 },55000);
});
