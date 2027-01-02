import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl(),local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('existing native treasury and drawer reconciliation without replay',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',sibling='',cashA='',cashSibling='',capital='',revenue='',expenseGl='';
 let siblingToday='',today='',through='',day='',cutoff:Date,terminal:Date,overnight:Date,refundAt:Date,missingAt:Date,correctionAt:Date,sh='';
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
  today=dates.current_day;through=dates.closed_day;day=dates.first_new_day;cutoff=await ts(day,'03:00');terminal=await ts(today,'03:00');overnight=await ts(today,'02:35');refundAt=await ts(today,'02:40');missingAt=await ts(today,'02:45');correctionAt=await ts(day,'22:00');
  org=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA]))[0].organization_id;
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','accounting.treasury.transfer','shifts.report.shift','shifts.day_close','customers.view','suppliers.view','inventory.view','raw_materials.view','inventory.ledger.view','warehouses.view','reports.costing','pos.view','pos.kds_view','shifts.view','waste.view','approvals.review','purchases.view','purchases.requests','purchases.rfq','purchases.receiving','production.manage','expenses.manage'])]);
  sibling=await row("INSERT INTO public.branches(name,organization_id,is_active) VALUES('QA other cutoff',$1,true) RETURNING id",[org]);
  await q("INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[ids.users.owner,sibling]);
  await q("SELECT public.seed_account_mappings($1)",[sibling]);await q("SELECT public.seed_treasury_accounts($1)",[sibling]);
  cashA=(await q("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_type='cash' AND scope='branch' AND is_active ORDER BY is_primary DESC,id LIMIT 1",[ids.branchA]))[0].id;
  cashSibling=(await q("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_type='cash' AND scope='branch' AND is_active ORDER BY is_primary DESC,id LIMIT 1",[sibling]))[0].id;
  async function map(key:string){return (await q("SELECT account_id FROM public.account_mappings WHERE branch_id=$1 AND semantic_key=$2",[ids.branchA,key]))[0].account_id as string;}
  capital=await map('capital');revenue=await map('revenue');expenseGl=await map('expense_default');
  await q("INSERT INTO public.branch_settings(branch_id,currency,business_day_mode,business_day_start,business_day_end,updated_at) VALUES($1,'EGP','fixed_time','03:00','03:00',$3),($2,'EGP','fixed_time','02:30','02:30',$3) ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=excluded.business_day_mode,business_day_start=excluded.business_day_start,business_day_end=excluded.business_day_end,currency='EGP',updated_at=excluded.updated_at",[ids.branchA,sibling,cutoff]);
  siblingToday=(await q("SELECT private.current_fixed_business_date($1,statement_timestamp())::text d",[sibling]))[0].d;
  await q("INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at) VALUES($1,$3,$4,transaction_timestamp()),($2,$5,$6,transaction_timestamp()) ON CONFLICT(branch_id) DO UPDATE SET business_date=excluded.business_date,started_at=excluded.started_at,updated_at=excluded.updated_at",[ids.branchA,sibling,today,terminal,siblingToday,await ts(siblingToday,'02:30')]);
  await closure(ids.branchA,through,await ts(through,'03:00'),cutoff);await closure(ids.branchA,day,cutoff,terminal);
  await closure(sibling,through,await ts(through,'02:30'),await ts(day,'02:30'));await closure(sibling,day,await ts(day,'02:30'),await ts(today,'02:30'));
  if(siblingToday!==today)await closure(sibling,today,await ts(today,'02:30'),await ts(siblingToday,'02:30'));
  // Actual native writer calls in the disposable database, before observation.
  async function native(sql:string,args:unknown[]){const r=await runAsPersist(db,ids.users.owner,sql,args);expect(r.error).toBeUndefined();const value=r.rows[0].r as Record<string,unknown>;expect(value,JSON.stringify(value)).toMatchObject({success:true});return String(value.transaction_id??value.expense_id);}
  src.deposit=await native('SELECT public.process_treasury_deposit($1,$2,$3,$4) r',[ids.branchA,cashA,100,'QA']);
  src.withdraw=await native('SELECT public.process_treasury_withdrawal($1,$2,$3,$4) r',[ids.branchA,cashA,10,'QA']);
  src.same=await native('SELECT public.process_treasury_transfer_v2($1,$2,$3,$4) r',[cashA,ids.treasuryBankA,20,'QA']);
  src.cross=await native('SELECT public.process_treasury_transfer_v2($1,$2,$3,$4) r',[cashA,cashSibling,25,'QA']);
  // The legacy process_expense RPC is intentionally not executable by users.
  expect((await q("SELECT has_function_privilege('authenticated','public.process_expense(uuid,text,text,numeric,numeric,text,uuid,date,text)','EXECUTE') allowed"))[0].allowed).toBe(false);
  src.nativeExpense=await native('SELECT public.post_shift_expense($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) r',[randomUUID(),ids.branchA,ids.shiftA,'ops','QA active shift',4,'cash',expenseGl,cashA,today,'QA']);
  const directAt=(await q("SELECT clock_timestamp() event_instant"))[0].event_instant as Date;
  src.directExpense=await row("INSERT INTO public.expenses(category,description,amount,tax_amount,branch_id,payment_method,expense_date,created_at,account_id) VALUES('ops','QA legacy',8,2,$1,'cash',$2,$3,$4) RETURNING id",[ids.branchA,today,directAt,expenseGl]);
  await journal(ids.branchA,today,'expense',src.directExpense,null,directAt,[[expenseGl,8,0],[await map('vat_receivable'),2,0],[ids.coaCashA,0,10]]);
  // Actual known legacy source shape and calendar label, synthetic existing
  // historical records (no financial posting function rerun for them).
  const depRef=randomUUID();
  src.legacy=await row("INSERT INTO public.treasury_transactions(branch_id,transaction_type,to_account_id,amount,reference_number,created_at) VALUES($1,'deposit',$2,20,$3,$4) RETURNING id",[ids.branchA,cashA,depRef,overnight]);
  src.legacyJournal=await journal(ids.branchA,today,'treasury_deposit',src.legacy,depRef,overnight,[[ids.coaCashA,20,0],[capital,0,20]]);
  sh=await row("INSERT INTO public.shifts(branch_id,cashier_id,opened_at,closed_at,status,opening_amount,created_at) VALUES($1,$2,$3,$4,'closed',0,$3) RETURNING id",[ids.branchA,ids.users.cashier,cutoff,terminal]);
  const invoice=randomUUID();
  src.sale=await row("INSERT INTO public.sales(invoice_number,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,refunded_amount,payment_method,status,created_at) VALUES($1,$2,$3,100,0,0,100,100,20,'split','completed',$4) RETURNING id",[invoice,ids.branchA,ids.whA,overnight]);
  await q("INSERT INTO public.sale_payments(sale_id,branch_id,payment_method,amount,refunded_amount,created_at) VALUES($1,$2,'cash',60,12,$3),($1,$2,'card',40,8,$3)",[src.sale,ids.branchA,overnight]);
  await q("INSERT INTO public.shift_operations(shift_id,operation_type,amount,payment_method,reference_type,reference_id,created_at) VALUES($1,'sale',60,'cash','sale',$2,$3),($1,'sale',40,'card','sale',$2,$3)",[sh,src.sale,overnight]);
  src.saleJournal=await journal(ids.branchA,today,'sale',src.sale,invoice,overnight,[[ids.coaCashA,60,0],[ids.coaBankA,40,0],[revenue,0,100]]);
  await q("INSERT INTO public.shift_operations(shift_id,operation_type,amount,payment_method,reference_type,reference_id,created_at) VALUES($1,'refund',10,'cash','refund',$2,$3),($1,'refund',5,'card','refund',$2,$3)",[sh,src.sale,refundAt]);
  src.refundJournal=await journal(ids.branchA,today,'refund',null,invoice,refundAt,[[revenue,15,0],[ids.coaCashA,0,10],[ids.coaBankA,0,5]]);
  // Missing earlier drawer rows must remain an explicit orphan. No repair.
  src.orphan=await journal(ids.branchA,today,'refund',null,invoice,missingAt,[[revenue,5,0],[ids.coaCashA,0,2],[ids.coaBankA,0,3]]);
  const correctedInvoice=randomUUID();
  src.corrected=await row("INSERT INTO public.sales(invoice_number,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at) VALUES($1,$2,$3,20,0,0,20,20,'card','completed',$4) RETURNING id",[correctedInvoice,ids.branchA,ids.whA,correctionAt]);
  await q("INSERT INTO public.shift_operations(shift_id,operation_type,amount,payment_method,reference_type,reference_id,created_at) VALUES($1,'sale',20,'card','sale',$2,$3)",[sh,src.corrected,correctionAt]);
  await journal(ids.branchA,day,'sale',src.corrected,correctedInvoice,correctionAt,[[ids.coaBankA,20,0],[revenue,0,20]]);
  await q("INSERT INTO public.audit_log(action,entity,entity_id,branch_id,created_at) VALUES('change_payment_method','sale',$1,$2,clock_timestamp())",[src.corrected,ids.branchA]);
  src.expense=await row("INSERT INTO public.expenses(category,description,amount,tax_amount,branch_id,payment_method,expense_date,created_at,account_id,shift_id,treasury_account_id,status) VALUES('ops','QA',7,0,$1,'cash',$2,$3,$4,$5,$6,'posted') RETURNING id",[ids.branchA,day,refundAt,expenseGl,sh,cashA]);
  await q("INSERT INTO public.shift_operations(shift_id,operation_type,amount,payment_method,reference_type,reference_id,created_at) VALUES($1,'expense',7,'cash','expense',$2,$3)",[sh,src.expense,refundAt]);
  await journal(ids.branchA,today,'expense',src.expense,null,refundAt,[[expenseGl,7,0],[ids.coaCashA,0,7]]);
  await q("INSERT INTO public.shift_operations(shift_id,operation_type,amount,payment_method,created_at) VALUES($1,'cash_in',5,'cash',$2),($1,'opening',0,'cash',$3)",[sh,refundAt,cutoff]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('matches actual native deposits, withdrawals, both transfer sides, linked cash/card payments, leaves orphan/refund and correction history unresolved',async ctx=>{
  if(!available)return ctx.skip();
  const ar=await runAsPersist(db,ids.users.owner,'SELECT public.prepare_fiscal_late_observed_archive($1,$2,$3,$4) r',[ids.branchA,through,through,randomUUID()]);
  expect(ar.error).toBeUndefined();const a=ar.rows[0].r as {archive_reference:string;source_digest:string};expect(a,JSON.stringify(a)).toMatchObject({success:true});
  const before=await q("SELECT id,md5(to_jsonb(t)::text) digest FROM public.treasury_transactions t WHERE id=ANY($1::uuid[]) ORDER BY id",[[src.deposit,src.withdraw,src.same,src.cross,src.legacy]]);
  const originalJournal=await q("SELECT id,entry_date::text declared_date,md5(to_jsonb(j)::text) digest FROM public.journal_entries j WHERE id=ANY($1::uuid[]) ORDER BY id",[[src.legacyJournal,src.saleJournal,src.refundJournal,src.orphan]]);
  const drawerBefore=await q("SELECT id,md5(to_jsonb(d)::text) digest FROM public.shift_operations d WHERE shift_id=$1 ORDER BY id",[sh]);
  await q("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
  const obs=(await q("SELECT private.fiscal_prepare_late_existing_event_observation($1,$2,$3,$4) r",[ids.branchA,a.archive_reference,a.source_digest,randomUUID()]))[0].r;expect(obs,JSON.stringify(obs)).toMatchObject({success:true,ready:false});
  for(const id of [src.deposit,src.withdraw]){
   const source=(await q("SELECT recognition_status,effective_date::text effective_date FROM private.fiscal_late_existing_event WHERE observation_id=$1 AND source_kind='treasury' AND source_role='record' AND source_id=$2",[obs.observation_reference,id]))[0];
   expect(source).toMatchObject({recognition_status:'recognized_lifecycle',effective_date:today});
  }
  const scopeSql="SELECT private.fiscal_late_single_treasury_scope(jsonb_populate_record(t,$2::jsonb),$3,ARRAY[$4::uuid,$5::uuid]) ok FROM public.treasury_transactions t WHERE id=$1";
  const scopeCheck=async(patch:Record<string,unknown>)=>(await q(scopeSql,[src.deposit,JSON.stringify(patch),org,ids.branchA,sibling]))[0].ok;
  expect(await scopeCheck({})).toBe(true);
  for(const patch of [{to_account_id:null},{to_account_id:cashSibling},{branch_id:sibling},{organization_id:randomUUID()},{to_branch_id:sibling},{from_account_id:cashA},{created_at:overnight.toISOString()}])expect(await scopeCheck(patch)).toBe(false);
  await db.query('SAVEPOINT ambiguous_treasury_account_mapping');try{
   await expect(q('UPDATE public.treasury_accounts SET account_id=(SELECT account_id FROM public.treasury_accounts WHERE id=$1) WHERE id=$2',[cashA,ids.treasuryBankA])).rejects.toThrow('treasury_accounts_branch_id_account_id_key');
  }finally{await db.query('ROLLBACK TO SAVEPOINT ambiguous_treasury_account_mapping');await db.query('RELEASE SAVEPOINT ambiguous_treasury_account_mapping');}
  expect(await scopeCheck({})).toBe(true);
  await db.query('SAVEPOINT original_treasury_journal_mismatch');try{
   await q("UPDATE public.journal_entry_lines SET debit=debit+1 WHERE journal_entry_id=(SELECT id FROM public.journal_entries WHERE reference_id=$1 AND reference_type='treasury_deposit') AND debit>0",[src.deposit]);
   expect(await scopeCheck({})).toBe(false);
  }finally{await db.query('ROLLBACK TO SAVEPOINT original_treasury_journal_mismatch');await db.query('RELEASE SAVEPOINT original_treasury_journal_mismatch');}
  expect(await scopeCheck({})).toBe(true);
  const directSource=(await q("SELECT recognition_status,effective_date::text effective_date FROM private.fiscal_late_existing_event WHERE observation_id=$1 AND source_kind='expense' AND source_id=$2",[obs.observation_reference,src.directExpense]))[0];
  expect(directSource,JSON.stringify(directSource)).toMatchObject({recognition_status:'recognized_lifecycle',effective_date:today});
  const call='SELECT private.fiscal_prepare_late_cash_reconciliation($1,$2,$3) r',args=[ids.branchA,obs.observation_reference,randomUUID()];
  const result=(await q(call,args))[0].r;expect(result,JSON.stringify(result)).toMatchObject({success:true,recorded_movements_only:true,full_balance:false,card_settlement_certified:false,source_financial_complete:false,ready:false});
  const pins=await q("SELECT family,source_key,status,reason,payload FROM private.fiscal_late_cash_reconciliation_pin WHERE reconciliation_id=$1",[result.reconciliation_reference]);
  const treasury=(id:string)=>pins.find(x=>x.family==='treasury'&&x.source_key===id);
  expect(treasury(src.deposit)).toMatchObject({status:'verified',payload:{effects:[expect.objectContaining({work_date:today,amount:100,treasury_account_id:cashA})]}});
  expect(treasury(src.withdraw)).toMatchObject({status:'verified',payload:{effects:[expect.objectContaining({work_date:today,amount:-10,treasury_account_id:cashA})]}});
  expect(treasury(src.same)).toMatchObject({status:'verified',payload:{effects:expect.arrayContaining([expect.objectContaining({amount:-20,treasury_account_id:cashA}),expect.objectContaining({amount:20,treasury_account_id:ids.treasuryBankA})])}});
  expect(treasury(src.cross)).toMatchObject({status:'verified',payload:{effects:expect.arrayContaining([expect.objectContaining({branch_id:ids.branchA,amount:-25}),expect.objectContaining({branch_id:sibling,amount:25})])}});
  expect(treasury(src.legacy)).toMatchObject({status:'verified',payload:{effects:[expect.objectContaining({work_date:day,amount:20})],journals:[expect.objectContaining({declared_entry_date:today,work_date:day,date_resolution:'linked_native_calendar_date_not_work_date'})]}});
  expect(pins.find(x=>x.family==='expense'&&x.source_key===src.directExpense)).toMatchObject({status:'verified',payload:{effects:[expect.objectContaining({work_date:today,amount:-10,treasury_account_id:cashA})]}});
  const drawer=(kind:string,ref?:string)=>pins.find(x=>x.family==='drawer'&&x.status==='verified'&&x.payload.operation_type===kind&&(!ref||x.payload.reference_id===ref));
  expect(drawer('sale',src.sale)).toMatchObject({payload:{work_date:day,effects:[{method:'card',amount:40},{method:'cash',amount:60}]}});
  expect(drawer('refund',src.sale)).toMatchObject({payload:{work_date:day,effects:[{method:'card',amount:-5},{method:'cash',amount:-10}]}});
  expect(drawer('expense',src.expense)).toMatchObject({payload:{effects:[{method:'cash',amount:-7}]}});
  expect(drawer('expense',src.nativeExpense)).toMatchObject({payload:{work_date:today,effects:[{method:'cash',amount:-4}]}});
  expect(drawer('cash_in')).toMatchObject({payload:{classification:'recorded_drawer_only',effects:[{method:'cash',amount:5}],journals:[]}});
  expect(pins.find(x=>x.family==='orphan_journal'&&x.source_key===src.orphan)).toMatchObject({status:'unresolved',reason:'MISSING_OR_AMBIGUOUS_ORIGINAL_REFUND_DRAWER'});
  expect(pins.some(x=>x.family==='drawer'&&x.reason==='PAYMENT_CORRECTION_HISTORY_REQUIRED')).toBe(true);
  const core=(await q("SELECT private.fiscal_prepare_late_existing_core_projection($1,$2,$3) r",[ids.branchA,obs.observation_reference,randomUUID()]))[0].r;
  expect(core,JSON.stringify(core)).toMatchObject({success:true,ready:false});
  const workProof=(await q("SELECT effective_date::text work_date,proof_status,payload FROM private.fiscal_late_existing_core_pin WHERE projection_id=$1 AND source_kind='journal' AND source_id=$2",[core.projection_reference,src.legacyJournal]))[0];
  expect(workProof).toMatchObject({work_date:day,proof_status:'verified_journal',payload:{entry_date:today,effective_work_date:day,linked_date_proof:{date_resolution:'linked_native_calendar_date_not_work_date'}}});
  const reader='SELECT private.fiscal_late_cash_reconciliation_report($1,$2,$3,$4) r';
  const report=(await q(reader,[ids.branchA,result.reconciliation_reference,day,day]))[0].r;
  expect(report,JSON.stringify(report)).toMatchObject({success:true,linked_treasury_movements:[expect.objectContaining({treasury_account_id:cashA,recorded_linked_treasury_movement:20})],
   drawer_movements_by_method:expect.arrayContaining([expect.objectContaining({method:'cash',operation_type:'sale',recorded_drawer_movement:60}),expect.objectContaining({method:'card',operation_type:'sale',recorded_drawer_movement:40}),expect.objectContaining({method:'cash',operation_type:'refund',recorded_drawer_movement:-10})]),
   do_not_sum_with_journal:true,full_balance:false,card_settlement_certified:false,complete:false});
  expect(report.unresolved_source_groups_all_branches).toBeGreaterThan(0);
  const current=(await q(reader,[ids.branchA,result.reconciliation_reference,today,today]))[0].r;
  expect(current,JSON.stringify(current)).toMatchObject({linked_treasury_movements:expect.arrayContaining([expect.objectContaining({treasury_account_id:cashA,recorded_linked_treasury_movement:35}),expect.objectContaining({treasury_account_id:ids.treasuryBankA,recorded_linked_treasury_movement:20})])});
  expect((await q(reader,[sibling,result.reconciliation_reference,siblingToday,siblingToday]))[0].r).toMatchObject({linked_treasury_movements:[expect.objectContaining({treasury_account_id:cashSibling,recorded_linked_treasury_movement:25})]});
  expect((await q(reader,[ids.branchA,result.reconciliation_reference,through,day]))[0].r).toMatchObject({success:false,error:'FISCAL_LATE_CASH_RANGE_UNSUPPORTED'});
  expect((await q(call,args))[0].r).toEqual(result);
  await q("RESET app.user_id");
  expect(await q("SELECT id,md5(to_jsonb(t)::text) digest FROM public.treasury_transactions t WHERE id=ANY($1::uuid[]) ORDER BY id",[[src.deposit,src.withdraw,src.same,src.cross,src.legacy]])).toEqual(before);
  expect(await q("SELECT id,entry_date::text declared_date,md5(to_jsonb(j)::text) digest FROM public.journal_entries j WHERE id=ANY($1::uuid[]) ORDER BY id",[[src.legacyJournal,src.saleJournal,src.refundJournal,src.orphan]])).toEqual(originalJournal);
  expect(await q("SELECT id,md5(to_jsonb(d)::text) digest FROM public.shift_operations d WHERE shift_id=$1 ORDER BY id",[sh])).toEqual(drawerBefore);
  expect((await q("SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1",[org]))[0].n).toBe(0);
 });
});
