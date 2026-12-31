/** Native private observed party evidence, synthetic records only. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success:boolean;ready?:boolean;observed_only?:boolean;error?:string;sources?:Array<Record<string,unknown>>;verified_receivables?:null;verified_payables?:null;verified_employee_receivables?:null};
describe.skipIf(!local)('inert private recorded party evidence source inspection',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',other='',customer='',employee='',sale='',employeeSale='',purchase='',entry='',opening='',receipt='',unlinked='',wrong='',managed='',legacy='',apply='',unapply='',orphan='',foreign='';
 const end='2025-12-31',stamp='2025-12-31T20:00:00Z';
 async function ins(sql:string,args:unknown[]){return (await db.query<{id:string}>(sql,args)).rows[0].id;}
 async function inspect(actor:string,o=org){
  await db.query("SELECT set_config('app.user_id',$1,true)",[actor]);
  try{return (await db.query<{result:Result}>('SELECT private.fiscal_inspect_party_evidence($1,$2) result',[o,end])).rows[0].result;}
  finally{await db.query('RESET app.user_id');}
 }
 async function saleRecord(branch:string,warehouse:string,party:string,isEmployee=false){
  return ins(`INSERT INTO public.sales(invoice_number,branch_id,warehouse_id,customer_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at)
   VALUES($1,$2,$3,$4,100,0,0,100,$6,$7,'completed',$5) RETURNING id`,['QA-'+randomUUID(),branch,warehouse,party,stamp,isEmployee?90:100,isEmployee?'credit':'cash']);
 }
 async function pay(party:string,target:string|null,amount=20){
  return ins(`INSERT INTO public.customer_payments(customer_id,branch_id,sale_id,amount,payment_method,created_at)
  VALUES($1,$2,$3,$5,'cash',$4) RETURNING id`,[party,ids.branchA,target,stamp,amount]);
 }
 async function allocation(target:string|null,event:string,reversal:string|null,amount:number){
  return ins(`INSERT INTO public.supplier_payment_allocations(supplier_payment_id,branch_id,supplier_id,target_type,purchase_id,target_reference,event_type,amount,reverses_allocation_id,reason_code,created_at)
   VALUES($1,$2,$3,'purchase',$4,'QA-PURCHASE-REFERENCE',$5,$6,$7,'QA_SOURCE_EVIDENCE',$8) RETURNING id`,[managed,ids.branchA,ids.suppA,target,event,amount,reversal,stamp]);
 }
 async function original(){
  return (await db.query(`SELECT 'sale' kind,id::text,md5(to_jsonb(s)::text) digest FROM public.sales s WHERE id=ANY($1::uuid[])
    UNION ALL SELECT 'purchase',id::text,md5(to_jsonb(p)::text) FROM public.purchases p WHERE id=$2
    UNION ALL SELECT 'receipt',id::text,md5(to_jsonb(p)::text) FROM public.customer_payments p WHERE id=ANY($3::uuid[])
    UNION ALL SELECT 'supplier_payment',id::text,md5(to_jsonb(p)::text) FROM public.supplier_payments p WHERE id=ANY($4::uuid[])
    UNION ALL SELECT 'allocation',id::text,md5(to_jsonb(p)::text) FROM public.supplier_payment_allocations p WHERE id=ANY($5::uuid[])
    UNION ALL SELECT 'opening',id::text,md5(to_jsonb(p)::text) FROM public.supplier_opening_balances p WHERE id=$6
    UNION ALL SELECT 'employee',id::text,md5(to_jsonb(p)::text) FROM public.employee_receivable_entries p WHERE id=$7
    ORDER BY kind,id`,[[sale,employeeSale,foreign],purchase,[receipt,unlinked,wrong],[managed,legacy],[apply,unapply,orphan],opening,entry])).rows;
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].id;
  other=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchB])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions=(permissions-'customers.view'-'suppliers.view')||$1::jsonb WHERE role='owner'",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'])]);
  await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,evidence_revision,first_period_start) VALUES($1,$2,0,$3)',[ids.branchA,org,end]);
  await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
   VALUES($1,$2,'closed','2026-01-01T01:00:00Z','2026-01-01T01:00:00Z',$3)`,[ids.branchA,end,{success:true,business_day_mode:'fixed_time',window_start:'2025-12-31T06:00:00Z',window_end:'2026-01-01T01:00:00Z',cash_after_outflows:0,payment_methods:[]}]);
  customer=ids.custA;employee=await ins("INSERT INTO public.customers(name,branch_id,customer_type) VALUES('QA employee',$1,'employee') RETURNING id",[ids.branchA]);
  sale=await saleRecord(ids.branchA,ids.whA,customer);employeeSale=await saleRecord(ids.branchA,ids.whA,employee,true);foreign=await saleRecord(ids.branchB,ids.whB,ids.custB);
  receipt=await pay(employee,employeeSale,5);unlinked=await pay(customer,null);wrong=await pay(customer,employeeSale);
  entry=await ins(`INSERT INTO public.employee_receivable_entries(branch_id,customer_id,occurred_at,created_at,entry_type,amount,settled_amount)
   VALUES($1,$2,'2025-01-01T10:00:00Z',$3,'opening_balance',35,30) RETURNING id`,[ids.branchA,employee,stamp]);
  purchase=await ins(`INSERT INTO public.purchases(invoice_number,supplier_id,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at)
   VALUES($1,$2,$3,$4,100,0,0,100,90,'credit','completed',$5) RETURNING id`,['QA-'+randomUUID(),ids.suppA,ids.branchA,ids.whA,stamp]);
  opening=await ins(`INSERT INTO public.supplier_opening_balances(supplier_id,branch_id,opening_date,amount,settled_amount,created_at)
   VALUES($1,$2,'2025-01-01',80,50,$3) RETURNING id`,[ids.suppA,ids.branchA,stamp]);
  managed=await ins(`INSERT INTO public.supplier_payments(supplier_id,branch_id,amount,payment_method,allocation_mode,created_at)
   VALUES($1,$2,30,'cash','managed',$3) RETURNING id`,[ids.suppA,ids.branchA,stamp]);
  legacy=await ins(`INSERT INTO public.supplier_payments(supplier_id,branch_id,amount,payment_method,allocation_mode,created_at)
   VALUES($1,$2,20,'cash','legacy',$3) RETURNING id`,[ids.suppA,ids.branchA,stamp]);
  apply=await allocation(purchase,'apply',null,20);unapply=await allocation(purchase,'unapply',apply,5);orphan=await allocation(null,'apply',null,10);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('requires current owner and original party permissions; no direct grants',async ctx=>{
  if(!available)return ctx.skip();
  expect(await inspect(ids.users.owner)).toEqual({success:false,error:'FISCAL_PARTY_AUTH_REQUIRED'});
  expect(await inspect(ids.users.owner,other)).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect(await inspect(ids.users.super_admin)).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect((await db.query("SELECT has_function_privilege('authenticated','private.fiscal_inspect_party_evidence(uuid,date)','EXECUTE') auth,has_function_privilege('anon','private.fiscal_inspect_party_evidence(uuid,date)','EXECUTE') anon,has_function_privilege('service_role','private.fiscal_inspect_party_evidence(uuid,date)','EXECUTE') service")).rows[0]).toEqual({auth:false,anon:false,service:false});
  await db.query(`UPDATE public.roles SET permissions=permissions||'["customers.view","suppliers.view"]'::jsonb WHERE role='owner'`);
 });
 it('actual source inspection keeps observed identities and managed reversal once, unknown historic allocations/opening and no aggregate or foreign data',async ctx=>{
  if(!available)return ctx.skip();const before=await original(),r=await inspect(ids.users.owner);
  expect(r).toMatchObject({success:true,ready:false,observed_only:true,verified_receivables:null,verified_payables:null,verified_employee_receivables:null});
  const rows=r.sources!;expect(rows.map(x=>x.id).sort()).toEqual([sale,employeeSale,purchase,entry,opening,receipt,unlinked,wrong,managed,legacy,apply,unapply,orphan].sort());
  const row=(id:string)=>rows.find(x=>x.id===id);
  expect(row(sale)).toMatchObject({kind:'sale',observed_row_amount:100,verified_historical_amount:null,blocker:'SALE_RECORD_MUTABLE_HISTORY_UNVERIFIED'});
  expect(row(employeeSale)).toMatchObject({kind:'sale',party_id:employee,current_party_kind:'employee'});
  expect(row(entry)).toMatchObject({kind:'employee_historical_entry',party_id:employee,observed_row_amount:35,blocker:'EMPLOYEE_OPENING_ALLOCATION_HISTORY_UNVERIFIED'});
  expect(row(receipt)).toMatchObject({kind:'customer_receipt',target_id:employeeSale,observed_work_date:end,blocker:'CUSTOMER_ALLOCATION_AMOUNT_HISTORY_UNVERIFIED'});
  expect(row(unlinked)).toMatchObject({target_id:null,blocker:'CUSTOMER_ALLOCATION_UNRECORDED'});
  expect(row(wrong)).toMatchObject({target_id:null,blocker:'CUSTOMER_ALLOCATION_LINK_UNVERIFIED'});
  expect(row(purchase)).toMatchObject({observed_row_amount:100,verified_historical_amount:null});
  expect(row(opening)).toMatchObject({recorded_source_date:'2025-01-01',observed_row_amount:80,blocker:'SUPPLIER_OPENING_UNVERIFIED'});
  expect(row(legacy)).toMatchObject({blocker:'SUPPLIER_LEGACY_ALLOCATION_UNRECORDED'});
  expect(row(apply)).toMatchObject({payment_id:managed,target_id:purchase,event_kind:'apply',observed_row_amount:20});
  expect(row(unapply)).toMatchObject({payment_id:managed,target_id:purchase,event_kind:'unapply',reverses_allocation_id:apply,observed_row_amount:5});
  expect(row(orphan)).toMatchObject({target_id:null,recorded_target_reference:'QA-PURCHASE-REFERENCE',blocker:'SUPPLIER_TARGET_LINK_UNVERIFIED'});
  for(const x of rows)expect(before.some(y=>y.id===x.id&&y.digest===x.digest)).toBe(true);
  expect(JSON.stringify(r)).not.toContain(foreign);expect(await inspect(ids.users.owner)).toEqual(r);expect(await original()).toEqual(before);
  expect((await db.query('SELECT private.fiscal_stage_ready($1) ready',[org])).rows[0].ready).toBe(false);
  expect((await db.query('SELECT count(*)::int n FROM private.fiscal_verified_branch_packet')).rows[0].n).toBe(0);
 });
});