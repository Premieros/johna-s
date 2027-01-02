import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl(),local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('existing recorded party book carry without owner reentry or replay',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',sibling='',cashA='',revenue='',expenseGl='';
 let today='',through='',day='',cutoff:Date,terminal:Date;
 const src:Record<string,string>={};
 async function q(sql:string,p:unknown[]=[]){return (await db.query(sql,p)).rows;}
 async function row(sql:string,p:unknown[]=[]){return String((await q(sql,p))[0].id);}
 async function ts(d:string,t:string){return (await q("SELECT (($1::date+$2::time) AT TIME ZONE 'Africa/Cairo') AS event_instant",[d,t]))[0].event_instant as Date;}
 async function closure(branch:string,d:string,ws:Date,we:Date){
  return row("INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot) VALUES($1,$2,'closed',$3::timestamptz,$3::timestamptz,$4::jsonb) RETURNING id",[branch,d,we,JSON.stringify({business_day_mode:'fixed_time',window_start:ws.toISOString(),window_end:we.toISOString(),cash_after_outflows:0,payment_methods:[],currency:'EGP'})]);
 }
 async function journal(branch:string,declared:string,ref:string,refId:string|null,refNumber:string|null,at:Date,lines:Array<[string,number,number]>){
  const j=await row("INSERT INTO public.journal_entries(entry_number,branch_id,entry_date,reference_type,reference_id,reference_number,description,created_at) VALUES($1,$2,$3,$4,$5,$6,'QA source',$7) RETURNING id",[randomUUID(),branch,declared,ref,refId,refNumber,at]);
  for(const [account,debit,credit] of lines)await q("INSERT INTO public.journal_entry_lines(journal_entry_id,account_id,debit,credit,created_at) VALUES($1,$2,$3,$4,$5)",[j,account,debit,credit,at]);
  return j;
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query("BEGIN; SET LOCAL timezone='UTC'");ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  const dates=(await q("SELECT d::text current_day,(d-2)::text closed_day,(d-1)::text first_new_day FROM (SELECT ((statement_timestamp() AT TIME ZONE 'Africa/Cairo')-interval '3 hours')::date d)x"))[0];
  today=dates.current_day;through=dates.closed_day;day=dates.first_new_day;cutoff=await ts(day,'03:00');terminal=await ts(today,'03:00');
  org=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA]))[0].organization_id;
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','accounting.treasury.transfer','shifts.report.shift','shifts.day_close','customers.view','suppliers.view','inventory.view','raw_materials.view','inventory.ledger.view','warehouses.view','reports.costing','pos.view','pos.kds_view','shifts.view','waste.view','approvals.review','purchases.view','purchases.requests','purchases.rfq','purchases.receiving','production.manage','expenses.manage','sales.payment.receive','procurement.payment.create'])]);
  sibling=await row("INSERT INTO public.branches(name,organization_id,is_active) VALUES('QA other cutoff',$1,true) RETURNING id",[org]);
  await q("INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[ids.users.owner,sibling]);
  await q("SELECT public.seed_account_mappings($1)",[sibling]);await q("SELECT public.seed_treasury_accounts($1)",[sibling]);
  cashA=(await q("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_type='cash' AND scope='branch' AND is_active ORDER BY is_primary DESC,id LIMIT 1",[ids.branchA]))[0].id;
  async function map(key:string){return (await q("SELECT account_id FROM public.account_mappings WHERE branch_id=$1 AND semantic_key=$2",[ids.branchA,key]))[0].account_id as string;}
  revenue=await map('revenue');expenseGl=await map('expense_default');
  await q("INSERT INTO public.branch_settings(branch_id,currency,business_day_mode,business_day_start,business_day_end,updated_at) VALUES($1,'EGP','fixed_time','03:00','03:00',$3),($2,'EGP','fixed_time','02:30','02:30',$3) ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=excluded.business_day_mode,business_day_start=excluded.business_day_start,business_day_end=excluded.business_day_end,currency='EGP',updated_at=excluded.updated_at",[ids.branchA,sibling,cutoff]);
  const siblingToday=(await q("SELECT private.current_fixed_business_date($1,statement_timestamp())::text d",[sibling]))[0].d;
  await q("INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at) VALUES($1,$3,$4,transaction_timestamp()),($2,$5,$6,transaction_timestamp()) ON CONFLICT(branch_id) DO UPDATE SET business_date=excluded.business_date,started_at=excluded.started_at,updated_at=excluded.updated_at",[ids.branchA,sibling,today,terminal,siblingToday,await ts(siblingToday,'02:30')]);
  await closure(ids.branchA,through,await ts(through,'03:00'),cutoff);await closure(ids.branchA,day,cutoff,terminal);
  await closure(sibling,through,await ts(through,'02:30'),await ts(day,'02:30'));await closure(sibling,day,await ts(day,'02:30'),await ts(today,'02:30'));
  if(siblingToday!==today)await closure(sibling,today,await ts(today,'02:30'),await ts(siblingToday,'02:30'));

  const old=await ts(through,'12:00');
  const oldNumber=randomUUID();
  const ar=await map('ar'),ap=await map('ap');
  const customer=await row("INSERT INTO public.customers(name,branch_id,customer_type) VALUES('QA book employee',$1,'employee') RETURNING id",[ids.branchA]);
  const supplier=await row("INSERT INTO public.suppliers(name,branch_id) VALUES('QA book supplier',$1) RETURNING id",[ids.branchA]);
  src.customer=customer;src.supplier=supplier;
  src.sale=await row("INSERT INTO public.sales(invoice_number,branch_id,warehouse_id,customer_id,subtotal,discount_amount,tax_amount,total,paid_amount,refunded_amount,payment_method,status,created_at) VALUES($1,$2,$3,$4,100,0,0,100,0,0,'credit','completed',$5) RETURNING id",[oldNumber,ids.branchA,ids.whA,customer,old]);
  src.saleJournal=await journal(ids.branchA,through,'sale',src.sale,oldNumber,old,[[ar,100,0],[revenue,0,100]]);
  await q("UPDATE public.journal_entry_lines SET customer_id=$1 WHERE journal_entry_id=$2 AND account_id=$3",[customer,src.saleJournal,ar]);
  src.purchase=await row("INSERT INTO public.purchases(invoice_number,branch_id,warehouse_id,supplier_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at) VALUES($1,$2,$3,$4,80,0,0,80,0,'credit','completed',$5) RETURNING id",[randomUUID(),ids.branchA,ids.whA,supplier,old]);
  src.purchaseJournal=await journal(ids.branchA,through,'purchase',src.purchase,null,old,[[expenseGl,80,0],[ap,0,80]]);
  await q("UPDATE public.journal_entry_lines SET supplier_id=$1 WHERE journal_entry_id=$2 AND account_id=$3",[supplier,src.purchaseJournal,ap]);
  // Existing native payment endpoints only; these are current test transactions, not replay.
  async function native(sql:string,args:unknown[]){const r=await runAsPersist(db,ids.users.owner,sql,args);expect(r.error).toBeUndefined();const value=r.rows[0].r as Record<string,unknown>;expect(value,JSON.stringify(value)).toMatchObject({success:true});return String(value.payment_id??value.transaction_id);}
  await native('SELECT public.process_treasury_deposit($1,$2,$3,$4) r',[ids.branchA,cashA,200,'QA']);
  src.customerPayment=await native('SELECT public.receive_payment($1,$2,$3,$4,$5,$6) r',[customer,ids.branchA,30,'cash',null,'QA']);
  src.supplierPayment=await native('SELECT public.pay_supplier_from_treasury($1,$2,$3,$4,$5,$6) r',[supplier,ids.branchA,20,cashA,src.purchase,'QA']);
  // Shift only this rolled-back synthetic fixture's native-written sources onto the saved after-midnight window.
  // Source reference, party, amount, and original native journal identity stay unchanged.
  for(const [table,id,at] of [['customer_payments',src.customerPayment,await ts(today,'01:00')],['supplier_payments',src.supplierPayment,await ts(today,'01:15')]]) {
   await q('UPDATE public.'+table+' SET created_at=$2 WHERE id=$1',[id,at]);
   await q("UPDATE public.journal_entries SET created_at=$2,entry_date=$3 WHERE branch_id=$4 AND reference_id=$1",[id,at,today,ids.branchA]);
   await q("UPDATE public.journal_entry_lines SET created_at=$2 WHERE journal_entry_id IN(SELECT id FROM public.journal_entries WHERE branch_id=$3 AND reference_id=$1)",[id,at,ids.branchA]);
  }
  src.dormant=await row("INSERT INTO public.customers(name,branch_id) VALUES('QA dormant no recorded debt',$1) RETURNING id",[ids.branchA]);
  src.masterOnly=await row("INSERT INTO public.customers(name,branch_id,balance) VALUES('QA legacy master only',$1,9) RETURNING id",[ids.branchA]);
  src.mismatch=await row("INSERT INTO public.customers(name,branch_id,customer_type) VALUES('QA missing journal employee',$1,'employee') RETURNING id",[ids.branchA]);
  await row("INSERT INTO public.sales(invoice_number,branch_id,warehouse_id,customer_id,subtotal,discount_amount,tax_amount,total,paid_amount,refunded_amount,payment_method,status,created_at) VALUES($1,$2,$3,$4,16,0,0,16,0,0,'credit','completed',$5) RETURNING id",[randomUUID(),ids.branchA,ids.whA,src.mismatch,old]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('carries recorded old customer and supplier obligations from balanced original GL and actual native later payments; keeps a missing journal unresolved',async ctx=>{
  if(!available)return ctx.skip();
  const ar=await runAsPersist(db,ids.users.owner,'SELECT public.prepare_fiscal_late_observed_archive($1,$2,$3,$4) r',[ids.branchA,through,through,randomUUID()]);
  expect(ar.error).toBeUndefined();const a=ar.rows[0].r as {archive_reference:string;source_digest:string};expect(a,JSON.stringify(a)).toMatchObject({success:true});
  const before=await q("SELECT id,md5(to_jsonb(t)::text) digest FROM public.journal_entries t WHERE id=ANY($1::uuid[]) ORDER BY id",[[src.saleJournal,src.purchaseJournal]]);
  const cp=await q("SELECT sale_id,reference_number FROM public.customer_payments WHERE id=$1",[src.customerPayment]);expect(cp[0].sale_id).toBeNull();
  expect(await q("SELECT reference_type,reference_number FROM public.journal_entries WHERE branch_id=$1 AND reference_id=$2",[ids.branchA,src.customerPayment])).toEqual([{reference_type:'employee_receivable_payment',reference_number:cp[0].reference_number}]);
  await q("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
  const obs=(await q("SELECT private.fiscal_prepare_late_existing_event_observation($1,$2,$3,$4) r",[ids.branchA,a.archive_reference,a.source_digest,randomUUID()]))[0].r;expect(obs,JSON.stringify(obs)).toMatchObject({success:true,ready:false});
  const core=(await q("SELECT private.fiscal_prepare_late_existing_core_projection($1,$2,$3) r",[ids.branchA,obs.observation_reference,randomUUID()]))[0].r;expect(core,JSON.stringify(core)).toMatchObject({success:true,ready:false});
  const linked=await q("SELECT k.effective_date::text work_date,k.proof_status,k.payload FROM private.fiscal_late_existing_core_pin k JOIN public.journal_entries j ON j.id::text=k.source_id WHERE k.projection_id=$1 AND j.reference_id=ANY($2::uuid[]) ORDER BY j.reference_type",[core.projection_reference,[src.customerPayment,src.supplierPayment]]);
  expect(linked).toHaveLength(2);
  for(const row of linked)expect(row).toMatchObject({work_date:day,proof_status:'verified_journal',payload:{entry_date:today,effective_work_date:day,linked_date_proof:{date_resolution:'linked_native_calendar_date_not_work_date'}}});
  const sql='SELECT private.fiscal_prepare_late_party_obligation_projection($1,$2,$3,$4) r',args=[ids.branchA,obs.observation_reference,core.projection_reference,randomUUID()];
  const proof=(await q(sql,args))[0].r;expect(proof,JSON.stringify(proof)).toMatchObject({success:true,recorded_book_candidate_only:true,ready:false,receipt_created:false});
  const p=(await q("SELECT party_id,status,reason,recorded_current_document_debt::text debt,recorded_current_gl::text gl,recorded_old_book_candidate::text old_book,verified_new_book_movement::text new_movement FROM private.fiscal_late_party_obligation_pin WHERE projection_id=$1 AND party_id=ANY($2::uuid[])",[proof.projection_reference,[src.customer,src.supplier,src.mismatch,src.dormant,src.masterOnly]]));
  const customer=p.find(x=>x.party_id===src.customer),supplier=p.find(x=>x.party_id===src.supplier),bad=p.find(x=>x.party_id===src.mismatch);
  expect(customer,JSON.stringify(p)).toMatchObject({status:'recorded_book_reconciled'});expect([Number(customer.debt),Number(customer.gl),Number(customer.old_book),Number(customer.new_movement)]).toEqual([70,70,100,-30]);
  expect(supplier,JSON.stringify(p)).toMatchObject({status:'recorded_book_reconciled'});expect([Number(supplier.debt),Number(supplier.gl),Number(supplier.old_book),Number(supplier.new_movement)]).toEqual([60,60,80,-20]);
  expect(bad).toMatchObject({status:'unresolved',reason:'DOCUMENTS_DO_NOT_RECONCILE_WITH_BOOK',old_book:null,new_movement:null});
  expect(p.find(x=>x.party_id===src.dormant)).toMatchObject({status:'no_recorded_obligation',reason:'NO_RECORDED_OBLIGATION_NOT_HISTORICAL_ZERO',debt:null,gl:null,old_book:null,new_movement:null});
  expect(p.find(x=>x.party_id===src.masterOnly)).toMatchObject({status:'unresolved',reason:'LEGACY_MASTER_BALANCE_CONTRADICTS_DOCUMENTS',old_book:null,new_movement:null});
  const report=(await q("SELECT private.fiscal_late_party_obligation_report($1,$2) r",[ids.branchA,proof.projection_reference]))[0].r;expect(report,JSON.stringify(report)).toMatchObject({success:true,recorded_book_candidate_only:true,complete:false,source_summary:{customer:{reconciled_recorded_old_book_subtotal:100,verified_new_book_movement_subtotal:-30},supplier:{reconciled_recorded_old_book_subtotal:80,verified_new_book_movement_subtotal:-20}}});
  expect((await q(sql,args))[0].r).toEqual(proof);
  // A changed native payment document must not certify even if the old journal still balances.
  await q('SAVEPOINT changed_receipt');
  await q('UPDATE public.customer_payments SET amount=amount+1 WHERE id=$1',[src.customerPayment]);
  const changed=(await q("SELECT private.fiscal_prepare_late_existing_core_projection($1,$2,$3) r",[ids.branchA,obs.observation_reference,randomUUID()]))[0].r;
  expect(changed).toMatchObject({success:true,ready:false});
  const refused=(await q("SELECT k.proof_status,k.effective_date FROM private.fiscal_late_existing_core_pin k JOIN public.journal_entries j ON j.id::text=k.source_id WHERE k.projection_id=$1 AND j.reference_id=$2",[changed.projection_reference,src.customerPayment]))[0];
  expect(refused).toMatchObject({proof_status:'unresolved',effective_date:null});
  await q('ROLLBACK TO SAVEPOINT changed_receipt');

  await q("RESET app.user_id");
  expect(await q("SELECT id,md5(to_jsonb(t)::text) digest FROM public.journal_entries t WHERE id=ANY($1::uuid[]) ORDER BY id",[[src.saleJournal,src.purchaseJournal]])).toEqual(before);
  expect((await q("SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1",[org]))[0].n).toBe(0);
 });
});
