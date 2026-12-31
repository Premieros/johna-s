/** Synthetic committed partial split-refund baseline. Disposable hosted CI DB only. */
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import type pg from 'pg';
import { getDbUrl,openDb } from './db';
import { canImpersonate,runAsPersist,seedRlsFixture,type RlsIds } from './rls';
import { attachRawComponentToUnit } from './componentTestFixtures';
const originalUrl=getDbUrl();
let enabled=false;
try { enabled=process.env.GITHUB_ACTIONS==='true' && process.env.CI==='true' && ['localhost','127.0.0.1','[::1]'].includes(new URL(originalUrl).hostname); } catch { /* CI-only */ }
type Result={success:boolean;error?:string;detail?:string;sale_id?:string;request_id?:string;status?:string;refunded_amount?:number;fully_refunded?:boolean;split_refund?:boolean};
describe.skipIf(!enabled).each(['baseline','corrected'] as const)('actual repeated partial split refund drawer trace (%s)',(mode)=>{
 let control:pg.Client, client:pg.Client, observer:pg.Client, ids:RlsIds;
 let created=false;
 const database='qa_partial_split_'+randomUUID().replace(/-/g,'');
 const product=randomUUID(),unit=randomUUID();
 const invoice='QA-PARTIAL-SPLIT-'+randomUUID();
 const q=async<T=Record<string,unknown>>(sql:string,args:unknown[]=[])=> (await observer.query<T & pg.QueryResultRow>(sql,args)).rows;
 const rpc=async(actor:string,sql:string,args:unknown[])=>{
   const r=await runAsPersist(client,actor,sql,args);expect(r.error).toBeUndefined();return r.rows[0].r as Result;
 };
 async function qty(){return Number((await q<{quantity:string}>('SELECT COALESCE(sum(quantity),0)::text quantity FROM public.inventory_unit_batches WHERE unit_id=$1 AND warehouse_id=$2',[unit,ids.whA]))[0].quantity);}
 beforeAll(async()=>{
  if(!/^qa_partial_split_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
  control=openDb(originalUrl);await control.connect();await control.query('CREATE DATABASE "'+database+'"');created=true;
  const url=new URL(originalUrl);url.pathname='/'+database;const dbUrl=url.toString();
  const migrate=(args:string[])=>execFileSync(process.execPath,['scripts/db/apply-migration.js',...args],{env:{...process.env,SUPABASE_DB_URL:dbUrl},encoding:'utf8',maxBuffer:20*1024*1024});
  migrate(['--file','supabase/ci/stub_auth.sql']);migrate(['--dir','supabase/migrations']);
  for(const path of ['supabase/ci/disable_subscription_guard.sql','supabase/ci/seed_raw_material_branch.sql','supabase/ci/permission_first_role_fixture.sql'])migrate(['--file',path]);
  client=openDb(dbUrl);observer=openDb(dbUrl);await client.connect();await observer.connect();
  if(mode==='corrected') await observer.query(readFileSync(new URL('../../scripts/candidates/repeat-split-refund-drawer-INERT_NOT_FOR_PRODUCTION.sql',import.meta.url),'utf8'));
  await observer.query('BEGIN');ids=await seedRlsFixture(observer);expect(await canImpersonate(observer)).toBe(true);
  await observer.query("UPDATE public.roles SET permissions=COALESCE(permissions,'[]'::jsonb)||'[\"sales.refund.create\"]'::jsonb WHERE role='cashier' AND NOT COALESCE(permissions,'[]'::jsonb)?'sales.refund.create'");
  await observer.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[ids.whA,ids.branchA]);
  await observer.query("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,'QA split product',$2,10,20,true)",[product,ids.branchA]);
  await observer.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA split ready unit','ready',$3,10,20,true)",[unit,'QA-'+unit,ids.branchA]);
  await observer.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[product,unit]);
  await observer.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,10,10)',[unit,ids.branchA,ids.whA]);
  await attachRawComponentToUnit(observer,unit,ids.branchA,ids.whA,10,10);
  await observer.query('UPDATE public.settings SET tax_enabled=false,tax_rate=0');
  await observer.query("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,'2026-09-01','closed','2026-09-02T01:00:00Z','2026-09-02T01:00:00Z',$2)",[ids.branchA,{success:true,window_start:'2026-09-01T06:00:00Z',window_end:'2026-09-02T01:00:00Z',cash_after_outflows:17,payment_methods:[]}]);
  await observer.query('COMMIT');
 },180000);
 afterAll(async()=>{
  for(const db of [client,observer])if(db){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});}
  if(control){if(created)await control.query('DROP DATABASE "'+database+'" WITH (FORCE)');await control.end();}
 },30000);
 it('two authorized committed one-unit returns retain tender/stock/journal evidence; corrected candidate preserves both drawer events',async()=>{
  const old=async()=>q("SELECT id,report_snapshot,closed_at FROM public.daily_closes WHERE branch_id=$1 ORDER BY id",[ids.branchA]);
  const sibling=async()=>q("SELECT to_jsonb(s) sale FROM public.sales s WHERE branch_id=$1 ORDER BY id",[ids.branchB]);
  const saved=await old(),other=await sibling();
  await client.query('BEGIN');
  const sale=await rpc(ids.users.cashier,`SELECT public.process_sale_split(p_invoice_number:=$1,p_branch_id:=$2,p_warehouse_id:=$3,p_customer_id:=NULL,p_salesperson_id:=$4,p_subtotal:=60,p_discount_amount:=0,p_discount_type:='amount',p_tax_amount:=0,p_bonus_amount:=0,p_total:=60,p_payments:=$5::jsonb,p_status:='completed',p_items:=$6::jsonb,p_shift_id:=$7,p_order_type:='takeaway',p_table_id:=NULL,p_order_id:=NULL,p_guest_count:=NULL) r`,
   [invoice,ids.branchA,ids.whA,ids.users.cashier,JSON.stringify([{payment_method:'cash',amount:15},{payment_method:'card',amount:45}]),JSON.stringify([{product_id:product,unit_name:'piece',quantity:3,unit_price:20,discount_amount:0,bonus_quantity:0,total:60}]),ids.shiftA]);
  expect(sale,JSON.stringify(sale)).toMatchObject({success:true});await client.query('COMMIT');
  const id=sale.sale_id!;expect(await qty()).toBe(7);
  const item=(await q<{id:string}>('SELECT id FROM public.sale_items WHERE sale_id=$1',[id]))[0].id;
  const tenders=()=>q('SELECT id,payment_method,amount::float8 amount,refunded_amount::float8 refunded FROM public.sale_payments WHERE sale_id=$1 ORDER BY payment_method',[id]);
  const drawer=()=>q('SELECT id,payment_method,amount::float8 amount,created_by FROM public.shift_operations WHERE shift_id=$1 AND reference_type=\'refund\' AND operation_type=\'refund\' AND reference_id=$2 ORDER BY payment_method,id',[ids.shiftA,id]);
  const journals=()=>q<{id:string;debit:number;credit:number;cash:number;bank:number;hash:string}>(`SELECT j.id,sum(l.debit)::float8 debit,sum(l.credit)::float8 credit,
    sum(CASE WHEN l.account_id=$3 THEN l.credit ELSE 0 END)::float8 cash,
    sum(CASE WHEN l.account_id=$4 THEN l.credit ELSE 0 END)::float8 bank,
    md5(to_jsonb(j)::text||jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) hash
   FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id
   WHERE j.branch_id=$1 AND j.reference_type='refund' AND j.reference_number=$2 GROUP BY j.id ORDER BY j.created_at,j.id`,[ids.branchA,invoice,ids.coaCashA,ids.coaBankA]);
  const original=async()=>q(`SELECT md5(to_jsonb(j)::text||jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) hash
   FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id WHERE j.reference_type='sale' AND j.reference_id=$1 GROUP BY j.id`,[id]);
  const orig=await original(),originalTenders=await tenders();
  expect(originalTenders.map(x=>[x.payment_method,x.amount,x.refunded])).toEqual([['card',45,0],['cash',15,0]]);
  const expected=async()=>Number((await q<{n:string}>('SELECT public._compute_shift_expected_cash($1)::text n',[ids.shiftA]))[0].n);
  const expectedBefore=await expected();
  const ledger=()=>q("SELECT id,quantity::float8 quantity,reference_type,entry_type FROM public.inventory_unit_entries WHERE reference_id=$1 AND unit_id=$2 ORDER BY id",[id,unit]);
  const originalLedger=await ledger();
  async function returnOne(reason:string){
   await client.query('BEGIN');const items=[{sale_item_id:item,quantity:1}];
   const noApproval=await rpc(ids.users.cashier,'SELECT public.process_refund($1,$2::jsonb,$3) r',[id,JSON.stringify(items),reason]);
   expect(noApproval).toMatchObject({success:false,error:'APPROVAL_REQUIRED'});
   const request=await rpc(ids.users.cashier,'SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) r',['refund','sale',id,JSON.stringify({items,reason,refund_total:20,invoice_number:invoice}),reason]);
   expect(request,JSON.stringify(request)).toMatchObject({success:true});
   const approval=await rpc(ids.users.branch_manager,'SELECT public.decide_manager_approval($1,true,$2) r',[request.request_id,'QA independent authorization']);
   expect(approval).toMatchObject({success:true,status:'approved'});
   const result=await rpc(ids.users.cashier,'SELECT public.process_refund($1,$2::jsonb,$3) r',[id,JSON.stringify(items),reason]);
   expect(result,JSON.stringify(result)).toMatchObject({success:true,refunded_amount:20,fully_refunded:false,split_refund:true});await client.query('COMMIT');
   expect((await q("SELECT status FROM public.approval_requests WHERE id=$1",[request.request_id]))[0]).toMatchObject({status:'consumed'});
   return request.request_id;
  }
  const approval1=await returnOne('QA first one-unit return');
  const firstDrawer=await drawer(),firstJournals=await journals(),firstLedger=await ledger();
  expect(firstDrawer.map(x=>[x.payment_method,x.amount])).toEqual([['card',15],['cash',5]]);
  expect(firstJournals).toHaveLength(1);expect(firstJournals[0]).toMatchObject({cash:5,bank:15});expect(firstJournals[0].debit).toBe(firstJournals[0].credit);
  expect(await qty()).toBe(8);expect(await expected()).toBe(expectedBefore-5);
  expect((await tenders()).map(x=>[x.payment_method,x.amount,x.refunded])).toEqual([['card',45,15],['cash',15,5]]);
  const approval2=await returnOne('QA second distinct one-unit return');expect(approval2).not.toBe(approval1);
  const secondDrawer=await drawer(),secondJournals=await journals(),secondLedger=await ledger();
  expect(await qty()).toBe(9);expect(await expected()).toBe(expectedBefore-10);
  expect((await tenders()).map(x=>[x.payment_method,x.amount,x.refunded])).toEqual([['card',45,30],['cash',15,10]]);
  expect((await tenders()).map(x=>x.id)).toEqual(originalTenders.map(x=>x.id));
  expect((await q("SELECT refunded_amount::float8 amount FROM public.sales WHERE id=$1",[id]))[0]).toEqual({amount:40});
  expect((await q("SELECT refunded_quantity::float8 quantity FROM public.sale_items WHERE id=$1",[item]))[0]).toEqual({quantity:2});
  expect(secondJournals).toHaveLength(2);expect(secondJournals).toContainEqual(firstJournals[0]);
  for(const journal of secondJournals){expect(journal).toMatchObject({cash:5,bank:15});expect(journal.debit).toBe(journal.credit);}
  expect(await original()).toEqual(orig);expect(await old()).toEqual(saved);expect(await sibling()).toEqual(other);
  if(mode==='baseline'){
   // Canonical baseline deliberately records the actual missing first event.
   expect(secondDrawer.map(x=>[x.payment_method,x.amount])).toEqual([['card',15],['cash',5]]);
   expect(secondDrawer.every(x=>!firstDrawer.some(y=>y.id===x.id))).toBe(true);
  } else {
   expect(secondDrawer.map(x=>[x.payment_method,x.amount])).toEqual([['card',15],['card',15],['cash',5],['cash',5]]);
   for(const row of firstDrawer)expect(secondDrawer).toContainEqual(row);
   expect(secondDrawer.filter(x=>!firstDrawer.some(y=>y.id===x.id))).toHaveLength(2);
   expect(new Set(secondDrawer.map(x=>x.id)).size).toBe(4);
   // A later failure when replacing the exact new placeholder rolls back
   // canonical inventory, tender allocation, approval and journal posting.
   await client.query('BEGIN');
   try {
    const reason='QA final return injected accounting failure',items=[{sale_item_id:item,quantity:1}];
    const unauthorized=await rpc(ids.users.cashier_b,'SELECT public.process_refund($1,$2::jsonb,$3) r',[id,JSON.stringify(items),reason]);
    expect(unauthorized.success).toBe(false);
    const request=await rpc(ids.users.cashier,'SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) r',
     ['refund','sale',id,JSON.stringify({items,reason,refund_total:20,invoice_number:invoice}),reason]);
    expect(request).toMatchObject({success:true});
    const decision=await rpc(ids.users.branch_manager,'SELECT public.decide_manager_approval($1,true,$2) r',[request.request_id,'QA independent authorization']);
    expect(decision).toMatchObject({success:true,status:'approved'});
    await client.query(`CREATE FUNCTION private.qa_split_refund_drawer_fail() RETURNS trigger LANGUAGE plpgsql AS $qa$ BEGIN
     RAISE EXCEPTION 'QA_SPLIT_REFUND_DRAWER_FAILURE'; END; $qa$;
     CREATE TRIGGER qa_split_refund_drawer_fail BEFORE INSERT ON public.shift_operations FOR EACH ROW
     WHEN (NEW.operation_type='refund' AND NEW.payment_method IN ('cash','card') AND NEW.reference_id='${id}'::uuid)
     EXECUTE FUNCTION private.qa_split_refund_drawer_fail();`);
    const failed=await rpc(ids.users.cashier,'SELECT public.process_refund($1,$2::jsonb,$3) r',[id,JSON.stringify(items),reason]);
    expect(failed).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(failed.detail).toContain('QA_SPLIT_REFUND_DRAWER_FAILURE');
    expect((await client.query("SELECT status FROM public.approval_requests WHERE id=$1",[request.request_id])).rows).toEqual([{status:'approved'}]);
    expect((await client.query("SELECT refunded_amount::float8 amount FROM public.sales WHERE id=$1",[id])).rows).toEqual([{amount:40}]);
    expect((await client.query("SELECT refunded_quantity::float8 qty FROM public.sale_items WHERE id=$1",[item])).rows).toEqual([{qty:2}]);
    expect((await client.query('SELECT id,payment_method,amount::float8 amount,created_by FROM public.shift_operations WHERE shift_id=$1 AND reference_type=\'refund\' AND operation_type=\'refund\' AND reference_id=$2 ORDER BY payment_method,id',[ids.shiftA,id])).rows).toEqual(secondDrawer);
    expect((await client.query('SELECT COALESCE(sum(quantity),0)::float8 qty FROM public.inventory_unit_batches WHERE unit_id=$1 AND warehouse_id=$2',[unit,ids.whA])).rows).toEqual([{qty:9}]);
    expect((await client.query("SELECT count(*)::int n FROM public.journal_entries WHERE branch_id=$1 AND reference_type='refund' AND reference_number=$2",[ids.branchA,invoice])).rows).toEqual([{n:2}]);
   } finally { await client.query('ROLLBACK'); }
   expect(await drawer()).toEqual(secondDrawer);expect(await journals()).toEqual(secondJournals);
  }
  expect(firstLedger.length).toBeGreaterThan(originalLedger.length);
  expect(secondLedger.length).toBeGreaterThan(firstLedger.length);
  console.info('QA_SPLIT_REFUND_RESULT',JSON.stringify({mode,originalTenderTotal:60,refundedTenderTotal:40,refundJournalCount:secondJournals.length,drawerRefundTotal:secondDrawer.reduce((n,x)=>n+Number(x.amount),0),originalDrawerEventsRetained:mode==='corrected',expectedCashDelta:(await expected())-expectedBefore,stockFinal:await qty()}));
 },30000);
});
