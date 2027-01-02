import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {randomUUID} from 'node:crypto';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type R={success?:boolean;error?:string;ready?:boolean;replay?:boolean;business_date?:string;source_digest?:string|null;rfq_id?:string;quotation_id?:string;purchase_id?:string;fully_received?:boolean;receipt_id?:string;status?:string;committed_revision?:number;supplier_id?:string};
describe.skipIf(!local)('private prospective direct RFQ product credit PO and full/partial actual GRNs',()=>{
 let db:pg.Client,ids:RlsIds,org='',day='',oldDay='',oldClose='',oldDigest='',available=false;
 const a=randomUUID(),b=randomUUID(),supplier=randomUUID();let unitA='',unitB='';
 async function q(sql:string,args:unknown[]=[]){return (await db.query(sql,args)).rows;}
 async function call(sql:string,args:unknown[],actor=ids.users.branch_manager):Promise<R>{
  const r=await runAsPersist(db,actor,sql,args);expect(r.error).toBeUndefined();return r.rows[0].r as R;
 }
 const state=(action:string,branch:string|null,doc:string|null,actor=ids.users.branch_manager)=>call('SELECT public.get_fiscal_procurement_rfq_state($1,$2,$3) r',[action,branch,doc],actor);
 const execute=(id:string,action:string,branch:string|null,doc:string|null,digest:string|null,payload:object,actor=ids.users.branch_manager,date=day)=>call('SELECT public.process_fiscal_procurement_rfq_action($1,$2,$3,$4,$5,$6,$7::jsonb) r',[id,action,branch,doc,date,digest,JSON.stringify(payload)],actor);
 async function action(name:string,branch:string|null,doc:string|null,payload:object,actor=ids.users.branch_manager){
  const preview=await state(name,branch,doc,actor);expect(preview,JSON.stringify(preview)).toMatchObject({success:true,ready:true,business_date:day});
  const id=randomUUID(),digest=preview.source_digest??null;const result=await execute(id,name,branch,doc,digest,payload,actor);
  expect(result,name+': '+JSON.stringify(result)).toMatchObject({success:true,replay:false});
  expect(await execute(id,name,branch,doc,digest,payload,actor)).toEqual({...result,replay:true});
  return result;
 }
 async function qty(product:string){return Number((await q("SELECT COALESCE(sum(quantity),0) n FROM public.inventory WHERE product_id=$1 AND branch_id=$2 AND warehouse_id=$3",[product,ids.branchA,ids.whA]))[0].n);}
 async function rev(){return Number((await q("SELECT evidence_revision FROM private.fiscal_period_registry WHERE branch_id=$1",[ids.branchA]))[0].evidence_revision);}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');await db.query("SET LOCAL TIME ZONE 'Africa/Cairo'");
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA]))[0].organization_id;
  await q("UPDATE public.roles SET permissions=permissions||'[\"purchases.manage\"]'::jsonb WHERE role='branch_manager'");
  await q("UPDATE public.roles SET permissions='[\"procurement.receive\"]'::jsonb WHERE role='cashier'");
  await q("UPDATE public.roles SET permissions=permissions||'[\"accounts.view\",\"reports.financial\",\"history.unlimited\",\"accounting.reconciliation.manage\",\"inventory.view\",\"inventory.ledger.view\",\"warehouses.view\",\"products.view\"]'::jsonb WHERE role='owner'");
  await q("INSERT INTO public.suppliers(id,name,branch_id) VALUES($1,'QA RFQ no previous credit',$2)",[supplier,ids.branchA]);
  for(const product of [a,b]){
   await q("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active,product_type) VALUES($1,'QA ready RFQ',$2,0,20,true,'ready')",[product,ids.branchA]);
   const base=await q("SELECT id,unit_name FROM public.product_units WHERE product_id=$1 AND is_base",[product]);
   if(base.length&&base[0].unit_name!=='piece')await q("UPDATE public.product_units SET unit_name='piece' WHERE id=$1",[base[0].id]);
   const name=base.length?'piece':(await q("INSERT INTO public.product_units(product_id,unit_name,conversion_factor,sale_price,cost_price,is_base) VALUES($1,'piece',1,20,10,true) RETURNING unit_name",[product]))[0].unit_name;
   if(product===a)unitA=name;else unitB=name;
  }
  await q("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time','00:00','00:00') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[ids.branchA]);
  day=(await q('SELECT private.current_fixed_business_date($1,now())::text d',[ids.branchA]))[0].d;oldDay=(await q('SELECT ($1::date-1)::text d',[day]))[0].d;
  await q("INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,private.business_day_fixed_cutoff($1,$2::date-1)) ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at",[ids.branchA,day]);
  await q("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0)",[ids.branchA,org,oldDay]);
  oldClose=(await q("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,$2,'closed',private.business_day_fixed_cutoff($1,$2),private.business_day_fixed_cutoff($1,$2),jsonb_build_object('success',true,'business_day_mode','fixed_time','window_start',private.business_day_fixed_cutoff($1,$2::date-1),'window_end',private.business_day_fixed_cutoff($1,$2))) RETURNING id",[ids.branchA,oldDay]))[0].id;
  oldDigest=(await q('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d;
  const cap=randomUUID(),boundary={[ids.branchA]:{daily_close_id:oldClose,digest:oldDigest,window_end:(await q('SELECT private.business_day_fixed_cutoff($1,$2) d',[ids.branchA,oldDay]))[0].d,confirmed_new_start:day}};
  await q("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[cap,org,randomUUID(),ids.users.owner,oldDay,{[ids.branchA]:0},boundary]);
  await q("INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,'{}','{}')",[org,cap,randomUUID(),ids.users.owner,oldDay,{[ids.branchA]:0},boundary]);
 });
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('real direct RFQ to exact selected credit PO, 3 actual GRNs and full journal once',async ctx=>{
  if(!available)return ctx.skip();
  expect((await q('SELECT private.fiscal_procurement_rfq_sources_current() ok'))[0].ok).toBe(true);
  expect((await q('SELECT private.fiscal_procurement_rfq_ready($1) ok',[org]))[0].ok).toBe(false);
  const request={request_id:null,due_date:null,notes:'QA dated RFQ',items:[{product_id:a,quantity:2,unit_name:unitA,notes:null},{product_id:b,quantity:3,unit_name:unitB,notes:null}]};
  expect(await state('create_rfq',ids.branchA,null)).toMatchObject({success:true,ready:false,error:'FISCAL_PROCUREMENT_RFQ_NOT_READY'});
  expect((await runAs(db,ids.users.branch_manager,"SELECT public.create_rfq($1,NULL,NULL,NULL,$2::jsonb) r",[ids.branchA,JSON.stringify(request.items)])).error).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
  for(const name of ['fiscal_stage_ready','fiscal_procurement_rfq_ready'])await q('CREATE OR REPLACE FUNCTION private.'+name+'(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$');
  expect(await state('create_rfq',ids.branchB,null)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
  expect(await execute(randomUUID(),'create_rfq',ids.branchA,null,null,request,ids.users.branch_manager,oldDay)).toMatchObject({success:false,error:'FISCAL_PROCUREMENT_RFQ_SOURCE_CHANGED'});
  const created=await action('create_rfq',ids.branchA,null,request);const rfq=created.rfq_id!;
  await action('send_rfq',null,rfq,{});
  const quotePacket={supplier_id:supplier,valid_until:null,delivery_days:null,notes:null,items:[{product_id:a,quantity:2,unit_cost:10},{product_id:b,quantity:3,unit_cost:7}]};
  const selected=(await action('record_quote',null,rfq,quotePacket)).quotation_id!;
  const other=(await action('record_quote',null,rfq,{...quotePacket,items:[{product_id:a,quantity:2,unit_cost:11},{product_id:b,quantity:3,unit_cost:8}]})).quotation_id!;
  await action('select_quote',null,selected,{});
  expect((await q("SELECT status FROM public.supplier_quotations WHERE id=$1",[other]))[0].status).toBe('rejected');
  const quoteState=await call('SELECT public.get_procurement_selected_quote_order_state($1,$2) r',[selected,ids.branchA]);
  expect(quoteState).toMatchObject({success:true,ready:true,supplier_id:supplier});
  const poPayload={supplier_id:supplier,warehouse_id:ids.whA,payment_method:'credit',notes:null,source_digest:quoteState.source_digest};
  const poState=await state('create_po',ids.branchA,selected);
  expect(await execute(randomUUID(),'create_po',ids.branchA,selected,poState.source_digest??null,{...poPayload,payment_method:'cash'})).toMatchObject({success:false,error:'FISCAL_PROCUREMENT_RFQ_SCOPE_UNSUPPORTED'});
  const po=(await action('create_po',ids.branchA,selected,poPayload)).purchase_id!;
  await action('submit_po',null,po,{});await action('approve_po',null,po,{});
  const lines=await q('SELECT id,product_id FROM public.purchase_items WHERE purchase_id=$1',[po]);const itemA=lines.find(x=>x.product_id===a).id,itemB=lines.find(x=>x.product_id===b).id;
  const first={items:[{purchase_item_id:itemA,quantity_received:1}]},second={items:[{purchase_item_id:itemB,quantity_received:3}]},last={items:[{purchase_item_id:itemA,quantity_received:1}]};
  expect((await q("SELECT count(*)::int n FROM public.supplier_payments sp WHERE sp.supplier_id=$1 AND sp.allocation_mode='managed' AND round(sp.amount-public._supplier_payment_net_allocated(sp.id),2)>0",[ids.suppA]))[0].n).toBeGreaterThan(0);
  expect(await qty(a)).toBe(0);expect(await qty(b)).toBe(0);
  const guardPreview=await state('receive_po',null,po,ids.users.cashier);
  await db.query('SAVEPOINT qa_existing_supplier_credit');try{
   // Isolated managed-credit fixture before the receipt call: do not
   // silently allocate or erase existing credit.
   await q("INSERT INTO public.supplier_payments(supplier_id,branch_id,amount,payment_method,reference_number) VALUES($1,$2,5,'cash',$3)",[supplier,ids.branchA,'QA-CREDIT-'+randomUUID()]);
   expect(await execute(randomUUID(),'receive_po',null,po,guardPreview.source_digest??null,first,ids.users.cashier)).toMatchObject({success:false,error:'FISCAL_PROCUREMENT_GRN_SOURCE_UNSUPPORTED'});
   expect(await qty(a)).toBe(0);expect(await qty(b)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_existing_supplier_credit');await db.query('RELEASE SAVEPOINT qa_existing_supplier_credit');}
  for(const actor of [ids.users.cashier,ids.users.branch_manager])expect((await runAs(db,actor,"SELECT public.receive_purchase_order($1,$2::jsonb) r",[po,JSON.stringify(first.items)])).error).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
  expect(await state('receive_po',null,po,ids.users.cashier_b)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
  expect(await action('receive_po',null,po,first,ids.users.cashier)).toMatchObject({fully_received:false,status:'partial'});
  expect(await qty(a)).toBe(1);expect(await qty(b)).toBe(0);
  expect((await q("SELECT id FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=$1",[po])).length).toBe(0);
  const before=await rev(),preview=await state('receive_po',null,po,ids.users.cashier);
  await db.query('SAVEPOINT qa_grn_receipt_fail');try{
   await q("CREATE FUNCTION private.qa_grn_fail() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'QA_TEST_FAIL'; END $f$; CREATE TRIGGER qa_grn_fail BEFORE INSERT ON private.fiscal_procurement_grn_proof FOR EACH ROW EXECUTE FUNCTION private.qa_grn_fail()");
   expect(await execute(randomUUID(),'receive_po',null,po,preview.source_digest??null,second,ids.users.cashier)).toMatchObject({success:false});
   expect(await qty(b)).toBe(0);expect(await rev()).toBe(before);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_grn_receipt_fail');await db.query('RELEASE SAVEPOINT qa_grn_receipt_fail');}
  expect(await action('receive_po',null,po,second,ids.users.cashier)).toMatchObject({fully_received:false,status:'partial'});
  expect(await qty(b)).toBe(3);expect((await q("SELECT id FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=$1",[po])).length).toBe(0);
  expect(await action('receive_po',null,po,last,ids.users.cashier)).toMatchObject({fully_received:true,status:'completed'});
  expect(await qty(a)).toBe(2);expect(await qty(b)).toBe(3);
  const journal=await q("SELECT id FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=$1",[po]);expect(journal).toHaveLength(1);
  expect(await q("SELECT a.code,l.debit::float8 debit,l.credit::float8 credit FROM public.journal_entry_lines l JOIN public.chart_of_accounts a ON a.id=l.account_id WHERE l.journal_entry_id=$1 ORDER BY a.code",[journal[0].id])).toEqual([{code:'1200',debit:41,credit:0},{code:'2000',debit:0,credit:41}]);
  const proofs=await q("SELECT fully_received,receipt_total::float8 value,invoice_total::float8 invoice,journal_id FROM private.fiscal_procurement_grn_proof WHERE purchase_id=$1",[po]);
  expect(proofs).toHaveLength(3);expect(proofs).toEqual(expect.arrayContaining([{fully_received:false,value:10,invoice:41,journal_id:null},{fully_received:true,value:10,invoice:41,journal_id:journal[0].id},{fully_received:false,value:21,invoice:41,journal_id:null}]));
  for(const [product,qv,val,n] of [[a,2,20,2],[b,3,21,1]] as const){
   const report=await call("SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'inventory',NULL,'product',$3,$4) r",[ids.branchA,day,product,ids.whA],ids.users.owner);
   expect(report,JSON.stringify(report)).toMatchObject({success:true,period_side:'new',full_quantity:null,full_value:null,recorded_procurement_grn_movement:{success:true,recorded_receipt_available:true,recorded_receipts:n,recorded_quantity:qv,recorded_value:val,opening_assessed:false,full_balance:false}});
  }
  expect((await q('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d).toBe(oldDigest);
  expect((await q("SELECT count(*)::int n FROM public.supplier_payments sp WHERE sp.supplier_id=$1 AND sp.allocation_mode='managed' AND round(sp.amount-public._supplier_payment_net_allocated(sp.id),2)>0",[ids.suppA]))[0].n).toBeGreaterThan(0);
  expect(await rev()).toBe(11);
 });
});
