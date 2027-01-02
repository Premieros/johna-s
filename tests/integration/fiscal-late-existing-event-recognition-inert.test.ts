import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl(),local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('existing post-cutoff source date recognition (no replay or seal)',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',sibling='',siblingWh='',cashA='',cashSibling='';
 let today='',through='',day='',next='',before='',oldStart:Date,cutoff:Date,newEnd:Date,overnight:Date,oldEvent:Date,gap:Date;
 const src:Record<string,string>={};
 async function q(sql:string,p:unknown[]=[]){return (await db.query(sql,p)).rows;}
 async function row(sql:string,p:unknown[]=[]){return String((await q(sql,p))[0].id);}
 async function ts(d:string,t:string){return (await q("SELECT (($1::date+$2::time) AT TIME ZONE 'Africa/Cairo') AS event_instant",[d,t]))[0].event_instant as Date;}
 async function closure(branch:string,d:string,ws:Date,we:Date){
  return row("INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot) VALUES($1,$2,'closed',$3::timestamptz+interval '1 minute',$3::timestamptz+interval '1 minute',$4::jsonb) RETURNING id",[branch,d,we,JSON.stringify({business_day_mode:'fixed_time',window_start:ws.toISOString(),window_end:we.toISOString(),cash_after_outflows:0,payment_methods:[],currency:'EGP'})]);
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query("BEGIN; SET LOCAL timezone='UTC'");ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  const dates=(await q("SELECT d::text current_day,(d-3)::text closed_day,(d-2)::text first_new_day,(d-1)::text overnight_day,(d-4)::text prior_day FROM (SELECT (statement_timestamp() AT TIME ZONE 'Africa/Cairo')::date d)x"))[0];
  today=dates.current_day;through=dates.closed_day;day=dates.first_new_day;next=dates.overnight_day;before=dates.prior_day;oldStart=await ts(through,'03:00');cutoff=await ts(day,'03:00');newEnd=await ts(next,'03:00');overnight=await ts(next,'02:45');oldEvent=await ts(day,'02:45');gap=await ts(next,'05:00');
  org=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA]))[0].organization_id;
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','accounting.treasury.transfer','shifts.report.shift','shifts.day_close','customers.view','suppliers.view','inventory.view','raw_materials.view','inventory.ledger.view','warehouses.view','reports.costing','pos.view','pos.kds_view','shifts.view','waste.view','approvals.review','purchases.view','purchases.requests','purchases.rfq','purchases.receiving','production.manage'])]);
  sibling=await row("INSERT INTO public.branches(name,organization_id,is_active) VALUES('QA other cutoff',$1,true) RETURNING id",[org]);
  await q("INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[ids.users.owner,sibling]);
  await q("SELECT public.seed_account_mappings($1)",[sibling]);await q("SELECT public.seed_treasury_accounts($1)",[sibling]);
  siblingWh=await row("INSERT INTO public.warehouses(name,branch_id,is_active) VALUES('QA warehouse',$1,true) RETURNING id",[sibling]);
  cashA=(await q("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_type='cash' AND scope='branch' AND is_active ORDER BY is_primary DESC,id LIMIT 1",[ids.branchA]))[0].id;
  cashSibling=(await q("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_type='cash' AND scope='branch' AND is_active ORDER BY is_primary DESC,id LIMIT 1",[sibling]))[0].id;
  await q("INSERT INTO public.branch_settings(branch_id,currency,business_day_mode,business_day_start,business_day_end) VALUES($1,'EGP','fixed_time','03:00','03:00'),($2,'EGP','fixed_time','02:30','02:30') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=excluded.business_day_mode,business_day_start=excluded.business_day_start,business_day_end=excluded.business_day_end,currency='EGP'",[ids.branchA,sibling]);
  await q("INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at) VALUES($1,$3,clock_timestamp(),clock_timestamp()),($2,$3,clock_timestamp(),clock_timestamp()) ON CONFLICT(branch_id) DO UPDATE SET business_date=excluded.business_date,started_at=excluded.started_at,updated_at=excluded.updated_at",[ids.branchA,sibling,today]);
  await closure(ids.branchA,through,oldStart,cutoff);await closure(ids.branchA,day,cutoff,newEnd);
  await closure(sibling,through,await ts(through,'02:30'),await ts(day,'02:30'));await closure(sibling,day,await ts(day,'02:30'),await ts(next,'02:30'));
  // Synthetic existing rows, not replayed through any posting function.
  async function journal(label:string,effective:string,at:Date){return row("INSERT INTO public.journal_entries(entry_number,branch_id,entry_date,description,created_at) VALUES($1,$2,$3,'QA source',$4) RETURNING id",[label+randomUUID(),ids.branchA,effective,at]);}
  src.journal=await journal('J',day,overnight);src.old=await journal('OLD',through,oldEvent);src.late=await journal('LATE',through,overnight);src.conflict=await journal('CONFLICT',next,overnight);src.gap=await journal('GAP',next,gap);
  await q("INSERT INTO public.journal_entry_lines(journal_entry_id,account_id,debit,credit,created_at) VALUES($1,$2,10,0,$4),($1,$3,0,10,$4)",[src.journal,ids.coaCashA,ids.coaBankA,overnight]);
  src.open=await row("INSERT INTO public.journal_entries(entry_number,branch_id,entry_date,description,created_at) VALUES($1,$2,$3,'QA open',clock_timestamp()) RETURNING id",[randomUUID(),ids.branchA,today]);
  const sh=await row("INSERT INTO public.shifts(branch_id,cashier_id,opened_at,closed_at,status,opening_amount,created_at) VALUES($1,$2,$3,$4,'closed',0,$3) RETURNING id",[ids.branchA,ids.users.cashier,cutoff,newEnd]);
  src.drawer=await row("INSERT INTO public.shift_operations(shift_id,operation_type,amount,payment_method,created_at) VALUES($1,'sale',10,'cash',$2) RETURNING id",[sh,overnight]);
  src.inventory=await row("INSERT INTO public.inventory_ledger(product_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_number,created_at) VALUES($1,$2,$3,-1,10,-10,10,9,'sale',$4,$5) RETURNING id",[ids.prodA,ids.branchA,ids.whA,randomUUID(),overnight]);
  src.quantityOnly=await row("INSERT INTO public.inventory_ledger(product_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_number,created_at) VALUES($1,$2,$3,1,2,3,9,10,'adjustment',$4,$5) RETURNING id",[ids.prodA,ids.branchA,ids.rows.warehouses.own,randomUUID(),overnight]);
  src.treasury=await row("INSERT INTO public.treasury_transactions(branch_id,organization_id,from_branch_id,to_branch_id,from_account_id,to_account_id,transaction_type,amount,reference_number,created_at) VALUES($1,$2,$1,$3,$4,$5,'transfer',10,$6,$7) RETURNING id",[ids.branchA,org,sibling,cashA,cashSibling,randomUUID(),overnight]);
  src.sale=await row("INSERT INTO public.sales(invoice_number,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at) VALUES($1,$2,$3,10,0,0,10,10,'cash','completed',$4) RETURNING id",[randomUUID(),ids.branchA,ids.whA,overnight]);
  src.tender=await row("INSERT INTO public.sale_payments(sale_id,branch_id,payment_method,amount,created_at) VALUES($1,$2,'cash',10,$3) RETURNING id",[src.sale,ids.branchA,overnight]);
  src.expense=await row("INSERT INTO public.expenses(category,description,amount,branch_id,expense_date,payment_method,created_at,shift_id) VALUES('ops','QA',10,$1,$2,'cash',$3,$4) RETURNING id",[ids.branchA,day,overnight,sh]);
  src.customer=await row("INSERT INTO public.customer_payments(customer_id,branch_id,amount,payment_method,reference_number,created_at) VALUES($1,$2,10,'cash',$3,$4) RETURNING id",[ids.custA,ids.branchA,randomUUID(),overnight]);
  src.supplier=await row("INSERT INTO public.supplier_payments(supplier_id,branch_id,amount,payment_method,reference_number,created_at) VALUES($1,$2,10,'cash',$3,$4) RETURNING id",[ids.suppA,ids.branchA,randomUUID(),overnight]);
  src.purchase=await row("INSERT INTO public.purchases(invoice_number,supplier_id,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at,approved_at) VALUES($1,$2,$3,$4,10,0,0,10,10,'cash','completed',$5,$5) RETURNING id",[randomUUID(),ids.suppA,ids.branchA,ids.whA,overnight]);
  src.receipt=await row("INSERT INTO public.purchase_receipts(receipt_number,purchase_id,branch_id,warehouse_id,received_at,created_at) VALUES($1,$2,$3,$4,$5,$5) RETURNING id",[randomUUID(),src.purchase,ids.branchA,ids.whA,overnight]);
  src.transfer=await row("INSERT INTO public.warehouse_transfers(transfer_number,from_warehouse_id,to_warehouse_id,branch_id,to_branch_id,status,created_at,requested_at,approved_at,updated_at) VALUES($1,$2,$3,$4,$5,'approved',$6,$6,$7,$7) RETURNING id",[randomUUID(),ids.whA,siblingWh,ids.branchA,sibling,oldEvent,overnight]);
  src.count=await row("INSERT INTO public.stock_counts(branch_id,warehouse_id,status,count_type,created_at,approved_at,applied_at,count_number) VALUES($1,$2,'applied','full',$3,$3,$3,$4) RETURNING id",[ids.branchA,ids.whA,overnight,randomUUID()]);
  const cat=await row("INSERT INTO public.waste_categories(name,is_active) VALUES($1,true) RETURNING id",['QA '+randomUUID()]);
  src.waste=await row("INSERT INTO public.waste_entries(branch_id,waste_category_id,waste_type,product_id,quantity,unit_cost,warehouse_id,status,created_at,updated_at,approved_at) VALUES($1,$2,'finished_good',$3,1,1,$4,'approved',$5,$5,$5) RETURNING id",[ids.branchA,cat,ids.prodA,ids.whA,overnight]);
  src.order=await row("INSERT INTO public.orders(order_number,branch_id,order_type,status,cashier_id,created_at,updated_at) VALUES($1,$2,'dine_in','open',$3,$4,$5) RETURNING id",[randomUUID(),ids.branchA,ids.users.cashier,oldEvent,overnight]);
  src.bank=await row("INSERT INTO public.bank_reconciliations(branch_id,treasury_account_id,statement_date,statement_balance,book_balance,difference,status,created_at) VALUES($1,$2,$3,0,0,0,'open',$4) RETURNING id",[ids.branchA,ids.treasuryBankA,through,overnight]);
  const unit=await row("INSERT INTO public.inventory_units(code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,'QA lifecycle unit','ready',$2,2,10,true) RETURNING id",[randomUUID(),ids.branchA]);
  src.unitEntry=await row("INSERT INTO public.inventory_unit_entries(unit_id,branch_id,warehouse_id,quantity,unit_cost,entry_type,reference_type,reference_id,created_at) VALUES($1,$2,$3,-1,2,'sale','sale',$4,$5) RETURNING id",[unit,ids.branchA,ids.whA,src.sale,overnight]);
  src.purchaseLine=await row("INSERT INTO public.purchase_items(purchase_id,product_id,quantity,unit_cost,total,created_at) VALUES($1,$2,1,10,10,$3) RETURNING id",[src.purchase,ids.prodA,overnight]);
  src.receiptLine=await row("INSERT INTO public.purchase_receipt_items(receipt_id,purchase_item_id,quantity_received,unit_cost) VALUES($1,$2,1,10) RETURNING id",[src.receipt,src.purchaseLine]);
  const destProduct=await row("INSERT INTO public.products(name,branch_id,cost_price,sale_price,is_active) VALUES('QA destination item',$1,10,10,true) RETURNING id",[sibling]);
  src.transferLine=await row("INSERT INTO public.warehouse_transfer_items(transfer_id,product_id,destination_product_id,quantity,unit_cost,created_at) VALUES($1,$2,$3,1,10,$4) RETURNING id",[src.transfer,ids.prodA,destProduct,oldEvent]);
  src.countLine=await row("INSERT INTO public.stock_count_items(stock_count_id,product_id,system_quantity,counted_quantity,unit_cost) VALUES($1,$2,10,9,10) RETURNING id",[src.count,ids.prodA]);
  src.bankLine=await row("INSERT INTO public.bank_statement_lines(reconciliation_id,statement_date,description,amount,created_at) VALUES($1,$2,'QA old statement',17,$3) RETURNING id",[src.bank,through,overnight]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('recognizes source-specific actual recorded dates, distinguishes lifecycle, conflicts and both branch effects without modifying them',async ctx=>{
  if(!available)return ctx.skip();
  const owner=ids.users.owner;
  const archiveSql='SELECT public.prepare_fiscal_late_observed_archive($1,$2,$3,$4) r';
  const ar=await runAsPersist(db,owner,archiveSql,[ids.branchA,through,through,randomUUID()]);expect(ar.error).toBeUndefined();
  const a=ar.rows[0].r as {archive_reference:string;source_digest:string};expect(a,JSON.stringify(a)).toMatchObject({success:true,summary:{terminal_consistent_branches:2}});
  const originals=await q("SELECT id,md5(to_jsonb(t)::text) digest FROM public.treasury_transactions t WHERE id=$1",[src.treasury]);
  const old=await q("SELECT id,md5(to_jsonb(d)::text) digest FROM public.daily_closes d WHERE branch_id=ANY($1::uuid[]) ORDER BY id",[[ids.branchA,sibling]]);
  await q("SELECT set_config('app.user_id',$1,true)",[owner]);
  const request=randomUUID(),args=[ids.branchA,a.archive_reference,a.source_digest,request];
  const prepSql='SELECT private.fiscal_prepare_late_existing_event_observation($1,$2,$3,$4) r';
  const result=(await q(prepSql,args))[0].r;expect(result,JSON.stringify(result)).toMatchObject({success:true,date_recognition_only:true,source_financial_complete:false,recorded_events_replayed:false,operational_balance_changed:false,ready:false,receipt_created:false});
  expect(result.unresolved_count).toBeGreaterThan(0);expect(result.recognized_count).toBeGreaterThan(0);expect(result.historical_omitted_count).toBeGreaterThan(0);
  const obs=result.observation_reference;
  const events=await q("SELECT branch_id,source_kind,source_id,source_role,recognition_status,effective_date::text effective_date,declared_date::text declared_date FROM private.fiscal_late_existing_event WHERE observation_id=$1",[obs]);
  const event=(kind:string,id:string,branch=ids.branchA,role?:string)=>events.find(x=>x.source_kind===kind&&x.source_id===id&&x.branch_id===branch&&(!role||x.source_role===role));
  expect(event('journal',src.journal)).toMatchObject({recognition_status:'recognized_new',effective_date:day,declared_date:day});
  expect(event('journal',src.old)).toBeUndefined();expect(event('journal',src.late)).toMatchObject({recognition_status:'late_old_effective_date',effective_date:null});
  expect(event('journal',src.conflict)).toMatchObject({recognition_status:'date_conflict',effective_date:null});expect(event('journal',src.gap)).toMatchObject({recognition_status:'unresolved_window',effective_date:null});
  expect(event('journal',src.open)).toMatchObject({recognition_status:'recognized_new',effective_date:today});
  expect(event('drawer',src.drawer)).toMatchObject({recognition_status:'recognized_new',effective_date:day});
  expect(event('inventory',src.inventory)).toMatchObject({recognition_status:'recognized_new',effective_date:day});
  expect(event('treasury',src.treasury,ids.branchA,'out')).toMatchObject({recognition_status:'recognized_new',effective_date:day});
  expect(event('treasury',src.treasury,sibling,'in')).toMatchObject({recognition_status:'unresolved_window',effective_date:null});
  for(const [kind,key] of [['sale','sale'],['sale_payment','tender'],['expense','expense'],['customer_payment','customer'],['supplier_payment','supplier'],['purchase','purchase'],['purchase_receipt','receipt'],['warehouse_transfer','transfer'],['stock_count','count'],['waste','waste']]){
   expect(event(kind,src[key]),kind).toMatchObject({recognition_status:'recognized_lifecycle',effective_date:day});
  }
  expect(event('inventory_unit_entry',src.unitEntry)).toMatchObject({recognition_status:'recognized_new',effective_date:day});
  for(const [kind,key] of [['purchase_item','purchaseLine'],['purchase_receipt_item','receiptLine'],['stock_count_item','countLine'],['warehouse_transfer_item','transferLine']])
   expect(event(kind,src[key]),kind).toMatchObject({recognition_status:'recognized_lifecycle',effective_date:day});
  expect(event('warehouse_transfer_item',src.transferLine,sibling,'destination')).toMatchObject({recognition_status:'unresolved_window'});
  expect(event('bank_statement_line',src.bankLine)).toMatchObject({recognition_status:'late_old_effective_date'});
  expect(event('warehouse_transfer',src.transfer,sibling,'destination')).toMatchObject({recognition_status:'unresolved_window'});
  expect(event('order',src.order)).toMatchObject({recognition_status:'cross_boundary_open_work'});
  expect(event('bank_reconciliation',src.bank)).toMatchObject({recognition_status:'late_old_effective_date'});
  expect(events.some(x=>x.branch_id===ids.branchB)).toBe(false);
  expect(Object.keys(result.source_summary)).toEqual(expect.arrayContaining(['journal','drawer','inventory','treasury','sale','sale_payment','expense','customer_payment','supplier_payment','purchase','purchase_receipt','warehouse_transfer','stock_count','waste','order','shift','bank_reconciliation','retired_production']));
  const readSql='SELECT private.fiscal_late_existing_event_date_read($1,$2,$3,$4,$5,$6,$7) r';
  expect((await q(readSql,[ids.branchA,obs,'journal',src.journal,'entry',day,day]))[0].r).toMatchObject({success:true,date:day,lifecycle_only:false,financial_amount_certified:false});
  expect((await q(readSql,[ids.branchA,obs,'sale',src.sale,'document',day,day]))[0].r).toMatchObject({success:true,date:day,lifecycle_only:true});
  expect((await q(readSql,[ids.branchA,obs,'journal',src.journal,'entry',through,day]))[0].r).toMatchObject({success:false,error:'FISCAL_LATE_EVENT_RANGE_UNSUPPORTED'});
  expect((await q(readSql,[sibling,obs,'treasury',src.treasury,'in',day,day]))[0].r).toMatchObject({success:false,error:'FISCAL_LATE_EVENT_DATE_UNKNOWN'});
  expect((await q(prepSql,args))[0].r).toEqual(result);
  const coreSql='SELECT private.fiscal_prepare_late_existing_core_projection($1,$2,$3) r',coreArgs=[ids.branchA,obs,randomUUID()];
  const core=(await q(coreSql,coreArgs))[0].r;
  expect(core,JSON.stringify(core)).toMatchObject({success:true,recorded_movements_only:true,full_balance:false,source_financial_complete:false,ready:false,receipt_created:false});
  expect(core.verified_journal_count).toBeGreaterThanOrEqual(1);expect(core.verified_inventory_count).toBeGreaterThanOrEqual(1);
  expect(core.quantity_only_count).toBeGreaterThanOrEqual(1);expect(core.unresolved_count).toBeGreaterThan(0);
  const pin=await q("SELECT source_id,proof_status,payload FROM private.fiscal_late_existing_core_pin WHERE projection_id=$1",[core.projection_reference]);
  expect(pin.find(x=>x.source_id===src.journal)).toMatchObject({proof_status:'verified_journal',payload:{debits:10,credits:10}});
  expect(pin.find(x=>x.source_id===src.open)).toMatchObject({proof_status:'unresolved'});
  expect(pin.find(x=>x.source_id===src.inventory)).toMatchObject({proof_status:'verified_inventory',payload:{quantity:-1,before_quantity:10,after_quantity:9,recorded_movement_value:-10}});
  expect(pin.find(x=>x.source_id===src.quantityOnly)).toMatchObject({proof_status:'quantity_only',payload:{quantity:1,recorded_movement_value:null}});
  const coreRead='SELECT private.fiscal_late_existing_core_report($1,$2,$3,$4,$5) r';
  const gl=(await q(coreRead,[ids.branchA,core.projection_reference,day,day,'journal']))[0].r;
  expect(gl,JSON.stringify(gl)).toMatchObject({success:true,rows:expect.arrayContaining([expect.objectContaining({account_id:ids.coaCashA,recorded_debit:10,recorded_credit:0,recorded_movement:10}),expect.objectContaining({account_id:ids.coaBankA,recorded_debit:0,recorded_credit:10,recorded_movement:-10})]),recorded_movements_only:true,full_balance:false,complete:false});
  expect(gl.unresolved_source_count).toBeGreaterThan(0);
  const stock=(await q(coreRead,[ids.branchA,core.projection_reference,day,day,'inventory']))[0].r;
  expect(stock,JSON.stringify(stock)).toMatchObject({success:true,rows:expect.arrayContaining([expect.objectContaining({warehouse_id:ids.whA,item_id:ids.prodA,recorded_quantity:-1,recorded_movement_value:-10}),expect.objectContaining({warehouse_id:ids.rows.warehouses.own,item_id:ids.prodA,recorded_quantity:1,recorded_movement_value:null,missing_cost_sources:1})]),full_balance:false,complete:false});
  expect((await q(coreRead,[ids.branchA,core.projection_reference,through,day,'journal']))[0].r).toMatchObject({success:false,error:'FISCAL_LATE_CORE_RANGE_UNSUPPORTED'});
  expect((await q(coreSql,coreArgs))[0].r).toEqual(core);

  await q("SELECT set_config('app.user_id',$1,true)",[ids.users.cashier_b]);expect((await q(prepSql,args))[0].r).toMatchObject({success:false,error:'FISCAL_LATE_EVENT_ACCESS_REQUIRED'});
  await q("RESET app.user_id");
  expect(await q("SELECT id,md5(to_jsonb(t)::text) digest FROM public.treasury_transactions t WHERE id=$1",[src.treasury])).toEqual(originals);
  expect(await q("SELECT id,md5(to_jsonb(d)::text) digest FROM public.daily_closes d WHERE branch_id=ANY($1::uuid[]) ORDER BY id",[[ids.branchA,sibling]])).toEqual(old);
  expect((await q("SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1",[org]))[0].n).toBe(0);
  expect((await q("SELECT has_function_privilege('authenticated','private.fiscal_prepare_late_existing_event_observation(uuid,uuid,text,uuid)','EXECUTE') auth"))[0].auth).toBe(false);
  const missing=await runAsPersist(db,owner,archiveSql,[ids.branchA,before,before,randomUUID()]);expect(missing.error).toBeUndefined();
  const no=missing.rows[0].r as {archive_reference:string;source_digest:string};expect(no,JSON.stringify(no)).toMatchObject({success:true,summary:{terminal_consistent_branches:0}});
  await q("SELECT set_config('app.user_id',$1,true)",[owner]);
  const blocked=(await q(prepSql,[ids.branchA,no.archive_reference,no.source_digest,randomUUID()]))[0].r;
  expect(blocked,JSON.stringify(blocked)).toMatchObject({success:true,recognized_count:0,ready:false,source_financial_complete:false});
  expect(blocked.unresolved_count).toBeGreaterThan(0);
  const unknown=(await q("SELECT recognition_status,effective_date FROM private.fiscal_late_existing_event WHERE observation_id=$1 AND source_kind='journal' AND source_id=$2",[blocked.observation_reference,src.journal]))[0];
  expect(unknown).toMatchObject({recognition_status:'unresolved_terminal',effective_date:null});
  await q("RESET app.user_id");
 });
});
