/** Native, owned disposable DB only: actual writer/fiscal registry race.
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
type Result={number?:string;success?:boolean;error?:string;detail?:string;capture_id?:string;receipt_id?:string;replay?:boolean;shift_id?:string;sale_id?:string;daily_close_id?:string;historically_certified?:boolean};
describe.skipIf(!enabled)('prospective receipt shared writer date guard, isolated actual committed race',()=>{
 let control:pg.Client,a:pg.Client,b:pg.Client,observer:pg.Client,ids:RlsIds;
 const database='qa_prospective_writer_'+randomUUID().replace(/-/g,'');
 let created=false,org='',otherOrg='';
 const product=randomUUID(),unit=randomUUID();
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
 async function currentSale(db:pg.Client,shift:string){
  const ticket=await operation(db,ids.users.cashier,'SELECT public.next_fiscal_pos_sale_number($1,$2,NULL) r',[ids.branchA,shift]);
  expect(ticket,JSON.stringify(ticket)).toMatchObject({success:true,original_workday_bound:true});
  return operation(db,ids.users.cashier,`SELECT public.process_sale_idempotent(
   p_client_operation_key := $6,p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
   p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,p_paid_amount := 20,
   p_payment_method := 'cash',p_status := 'completed',p_items := $4::jsonb,p_shift_id := $5,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,
   [ticket.number,ids.branchA,ids.whA,items,shift,randomUUID()]);
 }
 async function open(db:pg.Client){return operation(db,ids.users.cashier,"SELECT public.open_shift($1,0,'QA prospective actual opening') r",[ids.branchA]);}
 async function guardReject(db:pg.Client,pOrg:string,pBranch:string,day:string,pattern:RegExp){
  await db.query('BEGIN');try{await expect(db.query('SELECT private.fiscal_assert_open_date($1,$2,$3)',[pOrg,pBranch,day])).rejects.toThrow(pattern);}finally{await db.query('ROLLBACK');}
 }
 beforeAll(async()=>{
  if(!/^qa_prospective_writer_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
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
 it('actual owner receipt serializes a normal old-source refund and permits new-date checkout without historical certification',async()=>{
  // Configured actual nominal start after seed records, then a real cutoff.
  const times=(await observer.query<{start:Date;cutoff:Date}>("SELECT date_trunc('second',statement_timestamp()+interval '2 seconds') start,date_trunc('second',statement_timestamp()+interval '14 seconds') cutoff")).rows[0];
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
  const oldSale=sold.sale_id!,oldItem=(await observer.query<{id:string}>('SELECT id FROM public.sale_items WHERE sale_id=$1',[oldSale])).rows[0].id;
  await a.query('BEGIN');expect(await operation(a,ids.users.cashier,"SELECT public.close_shift($1,22,'QA prospective counted close') r",[shift])).toMatchObject({success:true,expected:20,actual:22,difference:2});await a.query('COMMIT');
  expect(await rev()).toBe(3);expect(await qty()).toBe(9);
  const choices={ [ids.branchA]:{
    cash:{mode:'carried_known',amount:22,reason:'QA actual counted fixture source'},
    card:{mode:'default_zero_unverified',amount:0,reason:'QA owner chooses new reporting zero only'},
    bank:{mode:'default_zero_unverified',amount:0,reason:'QA owner chooses new reporting zero only'}
  }};
  const confirmation=async(db:pg.Client,revision:number)=>actor(db,ids.users.owner,'SELECT private.fiscal_confirm_prospective_boundary($1,$2,$3,$4,$5) r',[org,cap,request,{[ids.branchA]:revision},choices]);
  await a.query('BEGIN');expect(await confirmation(a,3)).toMatchObject({success:false,error:'FISCAL_PROSPECTIVE_NOT_READY'});await a.query('ROLLBACK');
  await observer.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))+0.15)::float8)',[times.cutoff]);
  await a.query('BEGIN');const close=await operation(a,ids.users.super_admin,'SELECT public.day_close($1,$2::date) r',[ids.branchA,day]);expect(close,JSON.stringify(close)).toMatchObject({success:true,already_closed:false});await a.query('COMMIT');
  expect(await rev()).toBe(4);
  const originalPacket=(await observer.query('SELECT to_jsonb(c) packet FROM public.daily_closes c WHERE id=$1',[close.daily_close_id])).rows;
  const originalSale=(await observer.query('SELECT to_jsonb(s) sale FROM public.sales s WHERE id=$1',[oldSale])).rows;
  expect((await observer.query('SELECT business_date::text d FROM public.business_day_state WHERE branch_id=$1',[ids.branchA])).rows[0].d).toBe(next);
  // Explicit owned synthetic evidence: counted cash from actual counted
  // source, other categories assessed unverified; no operational balance write.
  expect((await observer.query('SELECT actual_amount::float8 amount FROM private.fiscal_shift_close_source WHERE shift_id=$1',[shift])).rows).toEqual([{amount:22}]);
  await observer.query(`INSERT INTO private.fiscal_prospective_opening_evidence(capture_id,branch_id,category,evidence_revision,historical_amount,source_reference)
   VALUES($1,$2,'cash',4,22,$3),($1,$2,'card',4,NULL,NULL),($1,$2,'bank',4,NULL,NULL)`,[cap,ids.branchA,'QA counted shift '+shift]);
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_prospective_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await a.query('BEGIN');expect(await confirmation(a,3)).toMatchObject({success:false,error:'FISCAL_STALE_PROPOSAL'});await a.query('ROLLBACK');
  await a.query('BEGIN');const tentative=await confirmation(a,4);expect(tentative,JSON.stringify(tentative)).toMatchObject({success:true,historically_certified:false});
  expect(await receipts()).toBe(0);await a.query('ROLLBACK');expect(await receipts()).toBe(0);expect(await rev()).toBe(4);
  await observer.query('SELECT private.fiscal_assert_open_date($1,$2,$3)',[org,ids.branchA,day]);
  // Actual owner confirmation holds common ordered registry. The actual
  // ordinary old-source refund cannot pass until that receipt commits.
  await a.query('BEGIN');const confirmed=await confirmation(a,4);expect(confirmed,JSON.stringify(confirmed)).toMatchObject({success:true,historically_certified:false});
  const pid=(await b.query<{pid:number}>('SELECT pg_backend_pid() pid')).rows[0].pid;
  await b.query('BEGIN');await b.query("SET LOCAL lock_timeout='5s'");
  const refunding=runAsPersist(b,ids.users.cashier,"SELECT public.process_refund($1,$2::jsonb,'QA old-source correction') r",[oldSale,JSON.stringify([{sale_item_id:oldItem,quantity:1}])]);
  void refunding.catch(()=>{});
  let waiting=false;
  for(let i=0;i<60;i++){
   if((await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') waiting",[pid])).rows[0].waiting){waiting=true;break;}
   await new Promise(resolve=>setTimeout(resolve,25));
  }
  if(!waiting){await a.query('ROLLBACK');await refunding.catch(()=>{});await b.query('ROLLBACK');}
  expect(waiting).toBe(true);expect(await receipts()).toBe(0);
  await a.query('COMMIT');
  const refused=await refunding;expect(refused.error).toBeUndefined();expect(refused.rows[0].r).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_PROSPECTIVE_PERIOD_FROZEN'});await b.query('ROLLBACK');
  expect(await receipts()).toBe(1);expect(await rev()).toBe(5);expect(await qty()).toBe(9);
  expect((await observer.query('SELECT to_jsonb(s) sale FROM public.sales s WHERE id=$1',[oldSale])).rows).toEqual(originalSale);
  expect((await observer.query('SELECT to_jsonb(c) packet FROM public.daily_closes c WHERE id=$1',[close.daily_close_id])).rows).toEqual(originalPacket);
  expect((await observer.query('SELECT sealed_through FROM private.fiscal_period_registry WHERE branch_id=$1',[ids.branchA])).rows[0].sealed_through).toBeNull();
  // A committed prospective receipt remains enforced even if the future
  // prospective confirmation readiness is subsequently false again.
  await observer.query("CREATE OR REPLACE FUNCTION private.fiscal_prospective_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT false $qa$");
  await guardReject(observer,org,ids.branchA,day,/FISCAL_PROSPECTIVE_PERIOD_FROZEN/);
  await observer.query('SELECT private.fiscal_assert_open_date($1,$2,$3)',[org,ids.branchA,next]);
  await guardReject(observer,org,ids.branchB,day,/FISCAL_BRANCH_SCOPE_UNKNOWN/);
  await observer.query('SELECT private.fiscal_assert_open_date($1,$2,$3)',[otherOrg,ids.branchB,day]);
  await a.query('BEGIN');const newOpened=await open(a);expect(newOpened,JSON.stringify(newOpened)).toMatchObject({success:true});await a.query('COMMIT');
  await a.query('BEGIN');const newSale=await currentSale(a,newOpened.shift_id!);expect(newSale,JSON.stringify(newSale)).toMatchObject({success:true});await a.query('COMMIT');
  expect(await qty()).toBe(8);expect(await rev()).toBe(7);
  expect((await observer.query('SELECT effective_date::text d FROM private.fiscal_sale_source WHERE sale_id=$1',[newSale.sale_id])).rows).toEqual([{d:next}]);
  expect((await observer.query('SELECT reporting_openings->($2::text) opening FROM private.fiscal_prospective_receipt WHERE organization_id=$1',[org,ids.branchA])).rows[0].opening).toMatchObject({cash:{historical_amount:22,new_reporting_opening:22,operational_balance_changed:false},card:{historical_amount:null,new_reporting_opening:0,mode:'default_zero_unverified'},bank:{historical_amount:null,new_reporting_opening:0}});
  // Ordinary topology mutation is fenced first; then a rollback-only
  // synthetic corrupt scope still cannot masquerade as the confirmed branch.
  await observer.query('BEGIN');
  try{await expect(observer.query("INSERT INTO public.branches(name,organization_id) VALUES('QA later branch',$1) RETURNING id",[org])).rejects.toThrow(/FISCAL_TOPOLOGY_VERSION_REQUIRED/);}
  finally{await observer.query('ROLLBACK');}
  await observer.query('BEGIN');
  try{
   await observer.query('ALTER TABLE public.branches DISABLE TRIGGER fiscal_direct_topology_guard');
   const newBranch=(await observer.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES('QA corrupt later branch',$1) RETURNING id",[org])).rows[0].id;
   await observer.query('ALTER TABLE public.branches ENABLE TRIGGER fiscal_direct_topology_guard');
   await observer.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0)',[newBranch,org,next]);
   await expect(observer.query('SELECT private.fiscal_assert_open_date($1,$2,$3)',[org,newBranch,next])).rejects.toThrow(/FISCAL_PROSPECTIVE_BRANCH_UNRESOLVED/);
  }finally{await observer.query('ROLLBACK');}
  expect((await observer.query('SELECT to_jsonb(c) packet FROM public.daily_closes c WHERE id=$1',[close.daily_close_id])).rows).toEqual(originalPacket);
 },45000);
});
