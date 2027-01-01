/** Synthetic committed partial split-refund baseline. Disposable hosted CI DB only. */
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import type pg from 'pg';
import { getDbUrl,openDb } from './db';
import { canImpersonate,runAsPersist,seedRlsFixture,type RlsIds } from './rls';
import { attachRawComponentToUnit } from './componentTestFixtures';
const originalUrl=getDbUrl();
const releaseName='20270101011500_split_refund_exact_writer_identity.sql';
let enabled=false;
try { enabled=process.env.GITHUB_ACTIONS==='true' && process.env.CI==='true' && ['localhost','127.0.0.1','[::1]'].includes(new URL(originalUrl).hostname); } catch { /* CI-only */ }
type Result={success:boolean;error?:string;detail?:string;sale_id?:string;request_id?:string;status?:string;refunded_amount?:number;fully_refunded?:boolean;split_refund?:boolean};
describe.skipIf(!enabled).each(['baseline','corrected'] as const)('actual repeated partial split refund drawer trace (%s)',(mode)=>{
 let control:pg.Client, client:pg.Client, observer:pg.Client, closer:pg.Client, ids:RlsIds;
 let created=false;
 const database='qa_partial_split_'+randomUUID().replace(/-/g,'');
 const product=randomUUID(),unit=randomUUID();
 const invoice='QA-PARTIAL-SPLIT-'+randomUUID();
 const q=async<T=Record<string,unknown>>(sql:string,args:unknown[]=[])=> (await observer.query<T & pg.QueryResultRow>(sql,args)).rows;
 const rpc=async(actor:string,sql:string,args:unknown[])=>{
   const r=await runAsPersist(client,actor,sql,args);expect(r.error).toBeUndefined();const result=r.rows[0].r as Result; for(const key of ['_internal_drawer_id','_internal_shift_id','_internal_journal_id']) expect(result).not.toHaveProperty(key);return result;
 };
 async function qty(){return Number((await q<{quantity:string}>('SELECT COALESCE(sum(quantity),0)::text quantity FROM public.inventory_unit_batches WHERE unit_id=$1 AND warehouse_id=$2',[unit,ids.whA]))[0].quantity);}
 beforeAll(async()=>{
  if(!/^qa_partial_split_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
  control=openDb(originalUrl);await control.connect();await control.query('CREATE DATABASE "'+database+'"');created=true;
  const url=new URL(originalUrl);url.pathname='/'+database;const dbUrl=url.toString();
  const migrate=(args:string[])=>execFileSync(process.execPath,['scripts/db/apply-migration.js',...args],{env:{...process.env,SUPABASE_DB_URL:dbUrl},encoding:'utf8',maxBuffer:20*1024*1024});
  migrate(['--file','supabase/ci/stub_auth.sql']);
  // Reconstruct exact pre-release canonical source in each unique disposable DB,
  // excluding only the new reviewed migration. The corrected fixture then uses
  // the regular migration runner to apply the actual runtime migration file.
  const priorDir=mkdtempSync(join(tmpdir(),'qa-split-refund-migrations-'));
  try{
   const names=readdirSync(new URL('../../supabase/migrations/',import.meta.url)).filter(x=>x.endsWith('.sql')).sort();
   expect(names).toContain(releaseName);
   for(const name of names)if(name!==releaseName)copyFileSync(new URL('../../supabase/migrations/'+name,import.meta.url),join(priorDir,name));
   migrate(['--dir',priorDir]);
  }finally{rmSync(priorDir,{recursive:true,force:true});}
  for(const path of ['supabase/ci/disable_subscription_guard.sql','supabase/ci/seed_raw_material_branch.sql','supabase/ci/permission_first_role_fixture.sql'])migrate(['--file',path]);
  client=openDb(dbUrl);observer=openDb(dbUrl);closer=openDb(dbUrl);await client.connect();await observer.connect();await closer.connect();
  const metadata=()=>q(`SELECT p.oid::regprocedure::text signature,md5(pg_get_functiondef(p.oid)) definition_hash,md5(p.prosrc) body_hash,
    p.proacl::text acl,pg_get_userbyid(p.proowner) owner_name,p.proconfig config,p.prosecdef secdef
    FROM pg_proc p WHERE p.oid IN('public.process_refund(uuid,jsonb,text)'::regprocedure,'public._process_refund_single_core(uuid,jsonb,text)'::regprocedure,'public.close_shift(uuid,numeric,text)'::regprocedure)
    ORDER BY p.oid::regprocedure::text`);
  if(mode==='corrected'){
   const migration=readFileSync(new URL('../../supabase/migrations/'+releaseName,import.meta.url),'utf8');
   // Verify the actual migration aborts atomically on definition drift or
   // privilege drift, on this disposable DB only. Restore each synthetic
   // perturbation before normal installation.
   for(const kind of ['body','acl'] as const){
    await observer.query('BEGIN');
    try{
     if(kind==='body'){
      const original=(await q<{d:string}>("SELECT pg_get_functiondef('public.process_refund(uuid,jsonb,text)'::regprocedure) d"))[0].d;
      const variant=original.replace('DECLARE','DECLARE\n-- QA source drift');
      expect(variant).not.toBe(original);await observer.query(variant);
     }else await observer.query('GRANT EXECUTE ON FUNCTION public.process_refund(uuid,jsonb,text) TO anon');
     const changed=await metadata();await observer.query('SAVEPOINT rejected_release');
     try{await expect(observer.query(migration)).rejects.toThrow('Canonical source metadata mismatch');}
     finally{await observer.query('ROLLBACK TO SAVEPOINT rejected_release');await observer.query('RELEASE SAVEPOINT rejected_release');}
     expect(await metadata()).toEqual(changed);
    }finally{await observer.query('ROLLBACK');}
   }
   // Current deployed ACL entries are exactly the clean replay set, but
   // in a different order. Exercise that exact semantic ordering without
   // changing the grant set, then require installation preserves it.
   await observer.query('REVOKE EXECUTE ON FUNCTION public.process_refund(uuid,jsonb,text) FROM service_role');
   await observer.query('GRANT EXECUTE ON FUNCTION public.process_refund(uuid,jsonb,text) TO service_role');
   expect((await q<{acl:string}>("SELECT p.proacl::text acl FROM pg_proc p WHERE p.oid='public.process_refund(uuid,jsonb,text)'::regprocedure"))[0].acl)
    .toBe('{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}');
  }
  const before=await metadata();
  if(mode==='corrected') migrate(['--file','supabase/migrations/'+releaseName]);
  const after=await metadata();
  if(mode==='corrected') expect((await q("SELECT version FROM public.schema_migrations WHERE version=$1",[releaseName.replace(/\.sql$/,'')]))).toHaveLength(1);
  const identity=(rows:Record<string,unknown>[])=>rows.map(p=>({signature:p.signature,acl:p.acl,owner_name:p.owner_name,config:p.config,secdef:p.secdef}));
  expect(identity(after)).toEqual(identity(before));
  if(mode==='corrected'){
   expect(after.filter(x=>!String(x.signature).endsWith('process_refund(uuid,jsonb,text)'))).toEqual(before.filter(x=>!String(x.signature).endsWith('process_refund(uuid,jsonb,text)')));
   const privateMeta=await q<{anon:boolean;authenticated:boolean;service:boolean;acl:string;definition:string}>(`SELECT has_function_privilege('anon',p.oid,'EXECUTE') anon,has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,has_function_privilege('service_role',p.oid,'EXECUTE') service,p.proacl::text acl,pg_get_functiondef(p.oid) definition FROM pg_proc p WHERE p.oid='private._split_refund_core_identity(uuid,jsonb,text)'::regprocedure`);
   expect(privateMeta).toHaveLength(1);
   expect(privateMeta[0]).toMatchObject({anon:false,authenticated:false,service:false,acl:'{postgres=X/postgres}'});
   expect(privateMeta[0].definition).toContain('RETURNING id INTO v_identity_drawer');
   expect(privateMeta[0].definition).toContain('v_identity_journal := public._post_journal_entry');
   const wrapper=(await q<{def:string}>(`SELECT pg_get_functiondef('public.process_refund(uuid,jsonb,text)'::regprocedure) def`))[0].def;
   expect(wrapper).not.toContain('v_prior_drawer');
   expect(wrapper).not.toContain('v_prior_journal');
   expect(wrapper).toContain('WHERE j.id=v_refund_entry');
   expect(wrapper).toContain('WHERE op.id=v_drawer_id');
  }
  console.info('QA_SPLIT_REFUND_METADATA',JSON.stringify({mode,before,after}));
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
  for(const db of [client,observer,closer])if(db){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});}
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

 // Separate canonical workflows; all remain in disposable synthetic schema.
 const money=(n:unknown)=>Math.round(Number(n)*100);
 async function activeShift(){return (await q<{id:string}>("SELECT id FROM public.shifts WHERE branch_id=$1 AND status='open'",[ids.branchA]))[0]?.id;}
 async function paymentRows(id:string){return q<{id:string;payment_method:string;amount:string;refunded:string}>('SELECT id,payment_method,amount::text amount,refunded_amount::text refunded FROM public.sale_payments WHERE sale_id=$1 ORDER BY id',[id]);}
 async function movements(id:string){return q<{id:string;payment_method:string;amount:string;shift_id:string}>("SELECT id,payment_method,amount::text amount,shift_id FROM public.shift_operations WHERE operation_type='refund' AND reference_type='refund' AND reference_id=$1 ORDER BY id",[id]);}
 async function journalRows(number:string){return q<{id:string;cash:string;bank:string;net:string;hash:string}>(`SELECT j.id,sum(CASE WHEN l.account_id=$3 THEN l.credit ELSE 0 END)::text cash,
  sum(CASE WHEN l.account_id=$4 THEN l.credit ELSE 0 END)::text bank,sum(l.debit-l.credit)::text net,
  md5(to_jsonb(j)::text||jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) hash
 FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id
 WHERE j.branch_id=$1 AND j.reference_type='refund' AND j.reference_number=$2 GROUP BY j.id ORDER BY j.id`,[ids.branchA,number,ids.coaCashA,ids.coaBankA]);}
 async function newSale(name:string,discount:number,tax:number,payments:{payment_method:string;amount:number}[]){
  const number='QA-'+name+'-'+randomUUID(),total=60-discount+tax;
  const shift=await activeShift();expect(shift).toBeTruthy();
  await client.query('BEGIN');
  const r=await rpc(ids.users.cashier,`SELECT public.process_sale_split(p_invoice_number:=$1,p_branch_id:=$2,p_warehouse_id:=$3,p_customer_id:=NULL,p_salesperson_id:=$4,p_subtotal:=60,p_discount_amount:=$5,p_discount_type:='amount',p_tax_amount:=$6,p_bonus_amount:=0,p_total:=$7,p_payments:=$8::jsonb,p_status:='completed',p_items:=$9::jsonb,p_shift_id:=$10,p_order_type:='takeaway',p_table_id:=NULL,p_order_id:=NULL,p_guest_count:=NULL) r`,
   [number,ids.branchA,ids.whA,ids.users.cashier,discount,tax,total,JSON.stringify(payments),JSON.stringify([{product_id:product,unit_name:'piece',quantity:3,unit_price:20,discount_amount:0,bonus_quantity:0,total:60}]),shift]);
  expect(r,JSON.stringify(r)).toMatchObject({success:true});await client.query('COMMIT');
  const id=r.sale_id!,item=(await q<{id:string}>('SELECT id FROM public.sale_items WHERE sale_id=$1',[id]))[0].id;
  const recorded=(await q<{total:string;tax_amount:string;discount_amount:string}>('SELECT total::text,tax_amount::text,discount_amount::text FROM public.sales WHERE id=$1',[id]))[0];
  expect(money(recorded.total)).toBe(money(total));expect(money(recorded.tax_amount)).toBe(money(tax));expect(money(recorded.discount_amount)).toBe(money(discount));
  return {id,item,number,shift,total};
 }
 async function approvalFor(sale:{id:string;item:string;number:string},reason:string){
   const items=[{sale_item_id:sale.item,quantity:1}];
   const request=await rpc(ids.users.cashier,'SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) r',
      ['refund','sale',sale.id,JSON.stringify({items,reason,refund_total:20,invoice_number:sale.number}),reason]);
   expect(request,JSON.stringify(request)).toMatchObject({success:true});
   const decision=await rpc(ids.users.branch_manager,'SELECT public.decide_manager_approval($1,true,$2) r',[request.request_id,'QA independently approved']);
   expect(decision).toMatchObject({success:true,status:'approved'});return {items,requestId:request.request_id!};
 }
 async function submit(sale:{id:string},items:unknown,reason:string){
   return rpc(ids.users.cashier,'SELECT public.process_refund($1,$2::jsonb,$3) r',[sale.id,JSON.stringify(items),reason]);
 }
 async function checkedRefund(sale:{id:string;item:string;number:string},reason:string,shiftless=false){
  const before=await paymentRows(sale.id),oldMoves=await movements(sale.id),oldJournals=await journalRows(sale.number),stock=await qty();
  await client.query('BEGIN');
  const {items,requestId}=await approvalFor(sale,reason);const result=await submit(sale,items,reason);
  expect(result,JSON.stringify(result)).toMatchObject({success:true,split_refund:true});await client.query('COMMIT');
  const after=await paymentRows(sale.id),afterMoves=await movements(sale.id),afterJournals=await journalRows(sale.number);
  const changes=after.map(row=>({method:row.payment_method,amount:money(row.refunded)-money(before.find(x=>x.id===row.id)!.refunded),cap:money(row.amount)}));
  expect(changes.every(x=>x.amount>=0&&x.amount<=x.cap)).toBe(true);
  const total=money(result.refunded_amount);expect(changes.reduce((n,x)=>n+x.amount,0)).toBe(total);
  expect(after.map(x=>[x.id,x.amount])).toEqual(before.map(x=>[x.id,x.amount]));
  const newJournal=afterJournals.filter(x=>!oldJournals.some(y=>y.id===x.id));expect(newJournal).toHaveLength(1);
  expect(money(newJournal[0].net)).toBe(0);expect(money(newJournal[0].cash)).toBe(changes.filter(x=>x.method==='cash').reduce((n,x)=>n+x.amount,0));
  expect(money(newJournal[0].bank)).toBe(changes.filter(x=>x.method!=='cash').reduce((n,x)=>n+x.amount,0));
  for(const row of oldJournals)expect(afterJournals).toContainEqual(row);
  if(shiftless){expect(afterMoves).toEqual(oldMoves);}
  else {
   const newMoves=afterMoves.filter(x=>!oldMoves.some(y=>y.id===x.id));
   expect(newMoves.map(x=>[x.payment_method,money(x.amount)]).sort()).toEqual(changes.filter(x=>x.amount>0).map(x=>[x.method,x.amount]).sort());
   if(mode==='corrected')for(const row of oldMoves)expect(afterMoves).toContainEqual(row);
  }
  expect(await qty()).toBe(stock+1);expect((await q('SELECT status FROM public.approval_requests WHERE id=$1',[requestId]))[0]).toMatchObject({status:'consumed'});
  return {total,changes,result};
 }
 it('transfer and cent residual preserve original tender allocations; tax/header discount outcome is recorded without changing canonical allocation',async()=>{
  // Three real original tender rows; actual canonical rounding order may depend
  // on their IDs. Validate exact recorded per-tender deltas, GL and drawer.
  const plain=await newSale('ROUNDING',0,0,[{payment_method:'cash',amount:13.01},{payment_method:'card',amount:19.98},{payment_method:'transfer',amount:27.01}]);
  const first=await checkedRefund(plain,'QA rounding first'),second=await checkedRefund(plain,'QA rounding second'),third=await checkedRefund(plain,'QA rounding third');
  expect(first.total+second.total+third.total).toBe(6000);expect(third.result.fully_refunded).toBe(true);
  expect((await paymentRows(plain.id)).map(x=>money(x.amount)-money(x.refunded))).toEqual([0,0,0]);
  const roundedDrawer=(await movements(plain.id)).reduce((n,x)=>n+money(x.amount),0);
  expect(roundedDrawer).toBe(mode==='corrected'?6000:third.total);
  // Canonical configured tax and legitimate explicit discount permission; this
  // is a separate synthetic role setting, not an application permission change.
  await observer.query("UPDATE public.roles SET permissions=COALESCE(permissions,'[]'::jsonb)||'[\"pos.discount\"]'::jsonb WHERE role='cashier' AND NOT COALESCE(permissions,'[]'::jsonb)?'pos.discount'");
  await observer.query("UPDATE public.settings SET tax_enabled=true,tax_rate=14");
  await observer.query("INSERT INTO public.branch_settings(branch_id,tax_enabled,tax_rate) VALUES($1,true,14) ON CONFLICT(branch_id) DO UPDATE SET tax_enabled=true,tax_rate=14",[ids.branchA]);
  const taxed=await newSale('TAX-DISCOUNT',3,7.98,[{payment_method:'cash',amount:17.13},{payment_method:'card',amount:20.02},{payment_method:'transfer',amount:27.83}]);
  const tx1=await checkedRefund(taxed,'QA taxable first'),tx2=await checkedRefund(taxed,'QA taxable second'),tx3=await checkedRefund(taxed,'QA taxable third');
  const actual=tx1.total+tx2.total+tx3.total;
  const residual=(await paymentRows(taxed.id)).reduce((n,x)=>n+money(x.amount)-money(x.refunded),0);
  expect(actual+residual).toBe(money(taxed.total));expect(tx3.result.fully_refunded).toBe(true);
  expect((await movements(taxed.id)).reduce((n,x)=>n+money(x.amount),0)).toBe(mode==='corrected'?actual:tx3.total);
  console.info('QA_SPLIT_REFUND_VARIANTS',JSON.stringify({mode,rounding:{original:6000,drawer:roundedDrawer,allocations:[first.changes,second.changes,third.changes]},
   taxed:{original:money(taxed.total),actual,residual,allocations:[tx1.changes,tx2.changes,tx3.changes]}}));
  await observer.query('UPDATE public.settings SET tax_enabled=false,tax_rate=0');
  await observer.query('UPDATE public.branch_settings SET tax_enabled=false,tax_rate=0 WHERE branch_id=$1',[ids.branchA]);
 },30000);
 let earlierSale: Awaited<ReturnType<typeof newSale>>|undefined;
 it('legitimate post-close shiftless refund preserves saved old shift row and does not create a drawer movement',async()=>{
   const sale=await newSale('SHIFTLESS',0,0,[{payment_method:'cash',amount:15},{payment_method:'card',amount:45}]); earlierSale=sale;
   // Existing shared policy fixture order exists only for RLS probes.
   await observer.query("UPDATE public.orders SET status='completed',payment_status='paid' WHERE branch_id=$1 AND status IN('open','held')",[ids.branchA]);
   const amount=Number((await q<{n:string}>('SELECT public._compute_shift_expected_cash($1)::text n',[sale.shift]))[0].n);
   await client.query('BEGIN');const closed=await rpc(ids.users.cashier,'SELECT public.close_shift($1,$2,$3) r',[sale.shift,amount,'QA legitimate closed shift']);
   expect(closed,JSON.stringify(closed)).toMatchObject({success:true});await client.query('COMMIT');expect(await activeShift()).toBeUndefined();
   const saved=await q('SELECT to_jsonb(s) original FROM public.shifts s WHERE id=$1',[sale.shift]);
   const result=await checkedRefund(sale,'QA actual unshifted refund',true);expect(result.total).toBe(2000);
   expect(await q('SELECT to_jsonb(s) original FROM public.shifts s WHERE id=$1',[sale.shift])).toEqual(saved);
   console.info('QA_SPLIT_REFUND_SHIFTLESS',JSON.stringify({mode,amount:result.total,drawerRows:(await movements(sale.id)).length,savedShiftUnchanged:true}));
 },30000);
 it.skipIf(mode==='baseline')('actual concurrent close consumes successful pending correction, and close-first refuses stale drawer event atomically',async()=>{
   const open=async()=>{await client.query('BEGIN');const r=await rpc(ids.users.cashier,'SELECT public.open_shift($1,0,$2) r',[ids.branchA,'QA actual next shared shift']);expect(r,JSON.stringify(r)).toMatchObject({success:true});await client.query('COMMIT');};
   const closeAs=async(shift:string,amount:number)=>{const r=await runAsPersist(closer,ids.users.cashier,'SELECT public.close_shift($1,$2,$3) r',[shift,amount,'QA actual concurrent close']);expect(r.error).toBeUndefined();return r.rows[0].r as Result;};
   const pid=async(db:pg.Client)=>Number((await db.query('SELECT pg_backend_pid() n')).rows[0].n);
   const waitForLock=async(id:number)=>{
    for(let i=0;i<80;i++){const row=(await q<{w:string}>("SELECT wait_event_type w FROM pg_stat_activity WHERE pid=$1",[id]))[0];if(row?.w==='Lock')return true;await new Promise(r=>setTimeout(r,25));}
    return false;
   };
   await open();const first=await newSale('REFUND-WINS',0,0,[{payment_method:'cash',amount:15},{payment_method:'card',amount:45}]);
   await client.query('BEGIN');const approved=await approvalFor(first,'QA refund first lock');const pending=await submit(first,approved.items,'QA refund first lock');expect(pending).toMatchObject({success:true});
   const expected=Number((await client.query('SELECT public._compute_shift_expected_cash($1)::text n',[first.shift])).rows[0].n);
   const closePid=await pid(closer);await closer.query('BEGIN');await closer.query("SET LOCAL lock_timeout='10s'");const waitingClose=closeAs(first.shift!,expected);
   const closeWait=await waitForLock(closePid);await client.query('COMMIT');const finishedClose=await waitingClose;expect(closeWait).toBe(true);
   expect(finishedClose,JSON.stringify(finishedClose)).toMatchObject({success:true});await closer.query('COMMIT');
   expect((await q('SELECT status,expected_amount::float8 expected FROM public.shifts WHERE id=$1',[first.shift]))[0]).toMatchObject({status:'closed',expected});
   expect((await movements(first.id)).reduce((n,x)=>n+money(x.amount),0)).toBe(2000);
   await open();const second=await newSale('CLOSE-WINS',0,0,[{payment_method:'cash',amount:15},{payment_method:'card',amount:45}]);
   await client.query('BEGIN');const prepared=await approvalFor(second,'QA close first lock');await client.query('COMMIT');
   const before=await paymentRows(second.id),beforeStock=await qty(),beforeJournals=await journalRows(second.number);
   const count=Number((await q<{n:string}>('SELECT public._compute_shift_expected_cash($1)::text n',[second.shift]))[0].n);
   await closer.query('BEGIN');const closeFirst=await closeAs(second.shift!,count);expect(closeFirst,JSON.stringify(closeFirst)).toMatchObject({success:true});
   const refundPid=await pid(client);await client.query('BEGIN');await client.query("SET LOCAL lock_timeout='10s'");const waitingRefund=submit(second,prepared.items,'QA close first lock');
   const refundWait=await waitForLock(refundPid);await closer.query('COMMIT');const refused=await waitingRefund;expect(refundWait).toBe(true);
   expect(refused).toMatchObject({success:false,error:'TRANSACTION_FAILED'});expect(refused.detail).toContain('SPLIT_REFUND_DRAWER_IDENTITY_UNVERIFIED');
   expect((await client.query('SELECT status FROM public.approval_requests WHERE id=$1',[prepared.requestId])).rows).toEqual([{status:'approved'}]);await client.query('ROLLBACK');
   expect(await paymentRows(second.id)).toEqual(before);expect(await qty()).toBe(beforeStock);expect(await journalRows(second.number)).toEqual(beforeJournals);expect(await movements(second.id)).toEqual([]);
   console.info('QA_SPLIT_REFUND_CONCURRENT_CLOSE',JSON.stringify({refundWins:closeWait,closeWins:refundWait,closedExpected:expected,refusedAtomically:true}));
 },30000);

 it('two distinct refunds for a prior closed-shift invoice in a new actual shift preserve cumulative current drawer outflow',async()=>{
   expect(earlierSale).toBeTruthy();const sale=earlierSale!;
   expect(await activeShift()).toBeUndefined();
   const originalSaved=await q('SELECT to_jsonb(s) original FROM public.shifts s WHERE id=$1',[sale.shift]);
   expect(await movements(sale.id)).toEqual([]); // earlier legitimate shiftless refund did not create a movement
   const earlier=(await paymentRows(sale.id)).reduce((n,x)=>n+money(x.refunded),0);expect(earlier).toBe(2000);
   await client.query('BEGIN');
   const opened=await rpc(ids.users.cashier,'SELECT public.open_shift($1,0,$2) r',[ids.branchA,'QA new shift for old-invoice refund']);
   expect(opened,JSON.stringify(opened)).toMatchObject({success:true});await client.query('COMMIT');
   const newShift=await activeShift();expect(newShift).toBeTruthy();expect(newShift).not.toBe(sale.shift);
   const currentExpected=async()=>money((await q<{n:string}>('SELECT public._compute_shift_expected_cash($1)::text n',[newShift!]))[0].n);
   const before=await currentExpected();
   const first=await checkedRefund(sale,'QA later shift first distinct refund');expect(first.total).toBe(2000);
   const firstRows=await movements(sale.id),cash1=first.changes.find(x=>x.method==='cash')!.amount;
   expect(firstRows.every(x=>x.shift_id===newShift)).toBe(true);expect(await currentExpected()).toBe(before-cash1);
   const second=await checkedRefund(sale,'QA later shift second distinct refund');expect(second.total).toBe(2000);expect(second.result.fully_refunded).toBe(true);
   const finalRows=await movements(sale.id),cash2=second.changes.find(x=>x.method==='cash')!.amount;
   expect(finalRows.every(x=>x.shift_id===newShift)).toBe(true);
   const current=await currentExpected(),drawer=finalRows.reduce((n,x)=>n+money(x.amount),0);
   expect((await paymentRows(sale.id)).map(x=>money(x.amount)-money(x.refunded))).toEqual([0,0]);
   expect(await q('SELECT to_jsonb(s) original FROM public.shifts s WHERE id=$1',[sale.shift])).toEqual(originalSaved);
   if(mode==='corrected'){
    expect(current).toBe(before-cash1-cash2);expect(drawer).toBe(4000);
    for(const row of firstRows)expect(finalRows).toContainEqual(row);
   }else{
    expect(current).toBe(before-cash2);expect(drawer).toBe(2000);
    expect(finalRows.every(x=>!firstRows.some(y=>y.id===x.id))).toBe(true);
   }
   console.info('QA_SPLIT_REFUND_CROSS_SHIFT',JSON.stringify({mode,originalShiftSavedUnchanged:true,distinctRefunds:2,actualCurrentOutflow:cash1+cash2,expectedDelta:current-before,drawerTotal:drawer}));
 },30000);
});
