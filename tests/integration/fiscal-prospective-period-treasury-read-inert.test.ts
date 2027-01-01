/** Native disposable exact receipt routing and immutable source parity, no financial action. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('inactive exact receipt period treasury selector',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',cashAccount='',receipt='',oldClose='',capture='',earlierClose='';
 let today='',first='',through='',earlier='',oldStart:Date,oldEnd:Date,firstStart:Date,firstEnd:Date,todayStart:Date;
 async function as<T>(actor:string,sql:string,args:unknown[]):Promise<T>{
  await db.query("SELECT set_config('app.user_id',$1,true)",[actor]);
  try{return (await db.query<{r:T}>(sql,args)).rows[0].r;}
  finally{await db.query('RESET app.user_id');}
 }
 async function projection(end=first,actor=ids.users.owner,branch=ids.branchA){
  return as<Record<string,unknown>>(actor,'SELECT private.fiscal_prospective_treasury_projection($1,$2,$3) r',[org,branch,end]);
 }
 async function period(from:string,to:string,actor=ids.users.owner,branch=ids.branchA,selectedReceipt=receipt){
  return as<Record<string,unknown>>(actor,'SELECT private.fiscal_prospective_period_treasury_read($1,$2,$3,$4,$5) r',[org,branch,selectedReceipt,from,to]);
 }
 async function close(day:string,branch:string,ws:Date,we:Date,cash:number,card:number){
  return (await db.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot)
   VALUES($1,$2,'closed',$3,$3,jsonb_build_object('success',true,'business_day_mode','fixed_time','window_start',$4::timestamptz,'window_end',$3::timestamptz,'cash_after_outflows',$5::numeric,'cash_sales',$5::numeric+3,'cash_expenses',2,'cash_purchases',1,'gross_sales',$5::numeric+3,'discounts',0,'taxes',0,'returns',0,'net_sales',$5::numeric+3,'expenses',2,'invoice_count',1,'shift_count',1,'payment_methods',jsonb_build_array(jsonb_build_object('method','card','sales_total',$6::numeric)))) RETURNING id`,
   [branch,day,we,ws,cash,card])).rows[0].id;
 }
 async function original(){
  return (await db.query('SELECT md5(to_jsonb(c)::text) digest FROM public.daily_closes c WHERE id=$1',[oldClose])).rows[0].digest;
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');await db.query("SET LOCAL TIME ZONE 'Africa/Cairo'");ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].id;
  cashAccount=(await db.query<{id:string}>('SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_id=$2',[ids.branchA,ids.coaCashA])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','accounting.treasury.transfer','shifts.report.shift','shifts.day_close'])]);
  const dates=(await db.query<{today:string;first:string;through:string;earlier:string;old_start:Date;old_end:Date;first_start:Date;first_end:Date;today_start:Date}>(`
   WITH d AS (SELECT (now() AT TIME ZONE 'Africa/Cairo')::date AS work_date)
   SELECT work_date::text today,(work_date-1)::text first,(work_date-2)::text through,(work_date-3)::text earlier,
     ((work_date-2)::timestamp AT TIME ZONE 'Africa/Cairo') old_start,
     ((work_date-1)::timestamp AT TIME ZONE 'Africa/Cairo')-interval '1 second' old_end,
     ((work_date-1)::timestamp AT TIME ZONE 'Africa/Cairo') first_start,
     (work_date::timestamp AT TIME ZONE 'Africa/Cairo')-interval '1 second' first_end,
     (work_date::timestamp AT TIME ZONE 'Africa/Cairo') today_start FROM d`)).rows[0];
  today=dates.today;first=dates.first;through=dates.through;earlier=dates.earlier;
  oldStart=dates.old_start;oldEnd=dates.old_end;firstStart=dates.first_start;firstEnd=dates.first_end;todayStart=dates.today_start;
  // Deliberately synthetic setup: existing generic fixture transaction samples
  // belong to the old period. Fund this isolated cash account for canonical transfer.
  await db.query('UPDATE public.treasury_transactions SET created_at=$2 WHERE branch_id=$1',[ids.branchA,oldStart]);
  await db.query('UPDATE public.treasury_accounts SET opening_balance=1000 WHERE id=$1',[cashAccount]);
  oldClose=await close(through,ids.branchA,oldStart,oldEnd,10000,20000);
  await close(first,ids.branchA,firstStart,firstEnd,25,4);
  const digest=await original();
  capture=(await db.query<{id:string}>(`INSERT INTO private.fiscal_prospective_capture(organization_id,request_id,owner_id,through_date,branch_revisions,boundaries,captured_at)
   VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,[org,randomUUID(),ids.users.owner,through,{[ids.branchA]:0},{[ids.branchA]:{qa_fixture:true}},oldStart])).rows[0].id;
  earlierClose=await close(earlier,ids.branchA,new Date(oldStart.getTime()-24*60*60*1000),new Date(oldStart.getTime()-1000),0,0);
  await db.query(`INSERT INTO private.fiscal_prospective_old_daily_close_pin(capture_id,branch_id,business_date,daily_close_id,source_digest,report_snapshot,captured_at)
  SELECT $1,branch_id,business_date,id,md5(to_jsonb(c)::text),report_snapshot,$2 FROM public.daily_closes c WHERE id=$3`,[capture,oldStart,earlierClose]);
  // Ordinary report paths remain available before a receipt, for actual
  // authenticated owner and existing service-role dashboard access.
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='owner'",[JSON.stringify(['reports.costing'])]);
  const dashboard="SELECT public.get_dashboard_sales_snapshot($1,$2,$3,$4,$5,'day','Africa/Cairo') r";
  const beforeArgs=[ids.branchA,oldStart,oldEnd,oldStart,oldEnd];
  expect((await runAs(db,ids.users.owner,dashboard,beforeArgs)).error).toBeUndefined();
  expect((await runAs(db,ids.users.owner,'SELECT public.get_current_raw_material_valuation($1) r',[ids.branchA])).error).toBeUndefined();
  expect((await runAs(db,ids.users.owner,'SELECT public.get_raw_material_financial_report($1,$2,$2) r',[ids.branchA,through])).error).toBeUndefined();
  await db.query('SAVEPOINT report_service_before');try{
   await db.query('RESET app.user_id');await db.query('SET LOCAL ROLE service_role');
   expect((await db.query(dashboard,beforeArgs)).rows[0].r).toMatchObject({current:expect.any(Object),previous:expect.any(Object)});
  }finally{await db.query('ROLLBACK TO SAVEPOINT report_service_before');await db.query('RESET ROLE');await db.query('RELEASE SAVEPOINT report_service_before');}
  receipt=(await db.query<{id:string}>(`INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings)
   VALUES($1,$2,$3,$4,$5,$6,$7,'{}'::jsonb,$8) RETURNING id`,[org,capture,randomUUID(),ids.users.owner,through,{[ids.branchA]:1},
    {[ids.branchA]:{daily_close_id:oldClose,digest,window_start:oldStart.toISOString(),window_end:oldEnd.toISOString(),confirmed_new_start:first}},
    {[ids.branchA]:{
      cash:{historical_amount:100,historical_source:'QA count',new_reporting_opening:100,mode:'carried_known'},
      card:{historical_amount:null,historical_source:null,new_reporting_opening:0,mode:'default_zero_unverified'},
      bank:{historical_amount:50,historical_source:'QA known',new_reporting_opening:60,mode:'owner_adjusted'}
    }}])).rows[0].id;
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('routes only exact pinned old and current receipt prefix, never reconstructs history or silently crosses cutoff',async ctx=>{
  if(!available)return ctx.skip();
  expect(await period(through,through,ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_TREASURY_ACCESS_REQUIRED'});
  expect(await period(through,through,ids.users.owner,ids.branchB)).toMatchObject({success:false,error:'FISCAL_TREASURY_ACCESS_REQUIRED'});
  expect(await period(through,through,ids.users.owner,ids.branchA,randomUUID())).toMatchObject({success:false,error:'FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'});
  const frozen=await period(earlier,through);
  const digest=await original();
  const originalReports=(await db.query("SELECT id,business_date::text,report_snapshot FROM public.daily_closes WHERE id=ANY($1::uuid[]) ORDER BY business_date",[[earlierClose,oldClose]])).rows;
  expect(frozen).toMatchObject({success:true,ready:false,receipt_id:receipt,period_side:'old',historically_certified:false,operational_listing:false,
   opening:null,movement_totals:null,reporting_ending:null,
   rows:[{id:earlierClose,business_date:earlier,source_origin:'capture_source_pin',recorded_report:originalReports[0].report_snapshot},
    {id:oldClose,business_date:through,source_origin:'terminal_receipt',source_digest:digest,recorded_report:originalReports[1].report_snapshot}]});
  expect(originalReports[0].report_snapshot).toMatchObject({cash_after_outflows:0,payment_methods:[{method:'card',sales_total:0}]});
  const earlierMissing=(await db.query<{d:string}>("SELECT ($1::date-1)::text d",[earlier])).rows[0].d;
  // Even an actual saved row is not a historical receipt-pinned source.
  await close(earlierMissing,ids.branchA,new Date(oldStart.getTime()-48*60*60*1000),new Date(oldStart.getTime()-24*60*60*1000-1000),500,600);
  expect(await period(earlierMissing,earlierMissing)).toMatchObject({success:false,error:'FISCAL_OLD_DAILY_CLOSE_UNPINNED',recorded_report:null,business_date:earlierMissing});
  expect(await period(through,first)).toMatchObject({success:false,error:'FISCAL_PERIOD_CROSS_CUTOFF',through_date:through,next_start:first});
  expect(await period(today,today)).toMatchObject({success:false,error:'FISCAL_NEW_PERIOD_OPENING_PREFIX_REQUIRED',next_start:first});
  // Actual authorized public treasury and daily entry paths reject mixed
  // legacy reads and route exact old saved snapshots without state mutation.
  const legacy=await as<Record<string,unknown>>(ids.users.owner,'SELECT public.get_branch_treasury_final_closes($1,365) r',[ids.branchA]);
  expect(legacy).toMatchObject({success:false,error:'FISCAL_PERIOD_EXPLICIT_RANGE_REQUIRED',through_date:through,next_start:first});
  const reader=(from:string,to:string,actor=ids.users.owner,branch=ids.branchA)=>as<Record<string,unknown>>(actor,'SELECT public.get_fiscal_period_treasury_report($1,$2,$3) r',[branch,from,to]);
  expect(await reader(earlier,through)).toMatchObject({success:true,period_side:'old',reporting_ending:null,rows:[
   {kind:'close',daily_close_id:earlierClose,business_date:earlier,cash:0,card:0,bank:null},
   {kind:'close',daily_close_id:oldClose,business_date:through,cash:10000,card:20000,bank:null}]});
  expect(await reader(through,first)).toMatchObject({success:false,error:'FISCAL_PERIOD_CROSS_CUTOFF'});
  expect(await reader(earlierMissing,earlierMissing)).toMatchObject({success:false,error:'FISCAL_OLD_DAILY_CLOSE_UNPINNED'});
  expect(await reader(earlier,through,ids.users.super_admin)).toEqual({success:false,error:'FISCAL_TREASURY_ACCESS_REQUIRED'});
  expect(await reader(earlier,through,ids.users.owner,ids.branchB)).toEqual({success:false,error:'FISCAL_TREASURY_ACCESS_REQUIRED'});
  const range=(from:string,to:string)=>as<Record<string,unknown>>(ids.users.owner,'SELECT public.get_day_closing_range_report($1,$2,$3) r',[ids.branchA,from,to]);
  expect(await range(earlier,through)).toMatchObject({rows:[
   {business_date:earlier,cash_after_outflows:0,snapshot:true},
   {business_date:through,cash_after_outflows:10000,snapshot:true}]});
  for(const [a,b,error] of [[through,first,'FISCAL_PERIOD_CROSS_CUTOFF'],[earlierMissing,earlierMissing,'FISCAL_DAY_RANGE_SOURCE_UNVERIFIED']] as const){
   await db.query('SAVEPOINT range_refusal');
   try{
    await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
    await expect(db.query('SELECT public.get_day_closing_range_report($1,$2,$3)',[ids.branchA,a,b])).rejects.toThrow(error);
   }finally{await db.query('ROLLBACK TO SAVEPOINT range_refusal');await db.query('RELEASE SAVEPOINT range_refusal');}
  }
  await db.query('SAVEPOINT operational_sales_refusal');
  try{
   await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
   await expect(db.query("SELECT public.get_operational_report_page('sales',$1,$2,$3,'{}',0,100,NULL,NULL)",[ids.branchA,earlier,through])).rejects.toThrow('FISCAL_PERIOD_OPERATIONAL_REPORT_REQUIRED');
  }finally{await db.query('ROLLBACK TO SAVEPOINT operational_sales_refusal');await db.query('RELEASE SAVEPOINT operational_sales_refusal');}
  const beforeDay=(await db.query('SELECT to_jsonb(s) r FROM public.business_day_state s WHERE branch_id=$1',[ids.branchA])).rows;
  expect(await as<Record<string,unknown>>(ids.users.owner,'SELECT public.get_day_closing_report($1,$2) r',[ids.branchA,through])).toMatchObject({success:true,fiscal_period_side:'old',snapshot:true,cash_after_outflows:10000});
  expect(await as<Record<string,unknown>>(ids.users.owner,'SELECT public.get_branch_treasury_final_close_report($1,$2) r',[ids.branchA,oldClose])).toMatchObject({success:true,fiscal_period_side:'old',snapshot:true,cash_after_outflows:10000});
  expect(await as<Record<string,unknown>>(ids.users.owner,'SELECT public.get_day_closing_report($1,$2) r',[ids.branchA,earlierMissing])).toEqual({success:false,error:'FISCAL_OLD_DAILY_CLOSE_UNPINNED'});
  expect((await db.query('SELECT to_jsonb(s) r FROM public.business_day_state s WHERE branch_id=$1',[ids.branchA])).rows).toEqual(beforeDay);
  expect(await reader(first,first)).toMatchObject({success:true,period_side:'new',reporting_ending:{cash:125,card:4,bank:60},rows:[{kind:'close',cash:25,card:4,bank:0}]});
  expect(await range(first,first)).toMatchObject({rows:[{business_date:first,cash_after_outflows:25,snapshot:true}]});
  const dashboardClosed=(from:string,to:string,actor=ids.users.owner,branch=ids.branchA)=>as<Record<string,unknown>>(actor,'SELECT public.get_fiscal_closed_dashboard_summary($1,$2,$3) r',[branch,from,to]);
  expect(await dashboardClosed(earlier,through)).toMatchObject({success:true,receipt_id:receipt,period_side:'old',complete_dashboard:false,physical_balance_verified:false,recorded_closed_days_only:true,reporting_ending:null,summary:{net_sales:10006,invoice_count:2,expenses:4},rows:[{business_date:earlier,net_sales:3,cash_after_outflows:0},{business_date:through,net_sales:10003,cash_after_outflows:10000}]});
  expect(await dashboardClosed(first,first)).toMatchObject({success:true,period_side:'new',summary:{net_sales:28,invoice_count:1},reporting_ending:{cash:125,card:4,bank:60}});
  expect(await dashboardClosed(through,first)).toMatchObject({success:false,error:'FISCAL_PERIOD_CROSS_CUTOFF'});
  expect(await dashboardClosed(earlierMissing,earlierMissing)).toMatchObject({success:false});
  expect(await dashboardClosed(first,first,ids.users.cashier_b,ids.branchB)).toMatchObject({success:false,error:'FISCAL_DASHBOARD_ACCESS_REQUIRED'});
  expect((await db.query("SELECT has_function_privilege('anon','public.get_fiscal_closed_dashboard_summary(uuid,date,date)','execute') anon,has_function_privilege('service_role','public.get_fiscal_closed_dashboard_summary(uuid,date,date)','execute') service")).rows[0]).toEqual({anon:false,service:false});

  const newFirst=await period(first,first);
  expect(newFirst).toEqual({...await projection(),period_side:'new',source_kind:'receipt_opening_and_current_period_posted_sources',operational_listing:false});
  expect(newFirst).toMatchObject({success:true,receipt_id:receipt,period_side:'new',
   opening:{card:{historical_amount:null,new_reporting_opening:0,mode:'default_zero_unverified'}},reporting_ending:{cash:125,card:4,bank:60}});
  const end=(await db.query<{d:Date}>("SELECT statement_timestamp() d")).rows[0].d;
  await close(today,ids.branchA,todayStart,end,30,5);
  expect(await period(first,today)).toMatchObject({success:true,period_side:'new',reporting_ending:{cash:155,card:9,bank:60}});
  expect(await period(earlier,through)).toEqual(frozen);expect(await period(first,first)).toEqual(newFirst);
  await db.query('SAVEPOINT old_pin_changed');
  try{
   await db.query("UPDATE public.daily_closes SET report_snapshot=report_snapshot||jsonb_build_object('cash_after_outflows',999) WHERE id=$1",[earlierClose]);
   expect(await period(earlier,through)).toMatchObject({success:false,error:'FISCAL_OLD_DAILY_CLOSE_SOURCE_CHANGED',recorded_report:null,business_date:earlier});
   expect(await period(first,first)).toEqual(newFirst);
  }finally{await db.query('ROLLBACK TO SAVEPOINT old_pin_changed');await db.query('RELEASE SAVEPOINT old_pin_changed');}
  await db.query('SAVEPOINT terminal_changed');
  try{
   await db.query("UPDATE public.daily_closes SET report_snapshot=report_snapshot||jsonb_build_object('cash_after_outflows',999) WHERE id=$1",[oldClose]);
   expect(await period(through,through)).toMatchObject({success:false,error:'FISCAL_ORIGINAL_BOUNDARY_CHANGED'});
   expect(await as<Record<string,unknown>>(ids.users.owner,'SELECT public.get_day_closing_report($1,$2) r',[ids.branchA,through])).toEqual({success:false,error:'FISCAL_ORIGINAL_BOUNDARY_CHANGED'});
   expect(await period(first,first)).toMatchObject({success:false,error:'FISCAL_ORIGINAL_BOUNDARY_CHANGED'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT terminal_changed');await db.query('RELEASE SAVEPOINT terminal_changed');}
  await db.query('SAVEPOINT immutable_pin');
  try{await expect(db.query("UPDATE private.fiscal_prospective_old_daily_close_pin SET source_digest='changed' WHERE capture_id=$1",[capture])).rejects.toThrow();}
  finally{await db.query('ROLLBACK TO SAVEPOINT immutable_pin');await db.query('RELEASE SAVEPOINT immutable_pin');}
  expect(await period(earlier,through)).toEqual(frozen);expect(await original()).toBe(digest);
  expect((await db.query("SELECT has_function_privilege('authenticated','private.fiscal_prospective_period_treasury_read(uuid,uuid,uuid,date,date)','EXECUTE') a,has_function_privilege('service_role','private.fiscal_prospective_period_treasury_read(uuid,uuid,uuid,date,date)','EXECUTE') s")).rows[0]).toEqual({a:false,s:false});
  // Do not silently fall through to legacy treasury/day writers after a
  // receipt when their actual fiscal stage remains inactive.
  const movementBefore=(await db.query('SELECT count(*)::int n FROM public.treasury_transactions WHERE branch_id=$1',[ids.branchA])).rows[0].n;
  for(const [query,args] of [
   ['SELECT public.process_treasury_deposit($1,$2,5,NULL) r',[ids.branchA,cashAccount]],
   ['SELECT public.day_close($1,$2) r',[ids.branchA,through]]
  ] as const){
   await db.query('SAVEPOINT writer_after_receipt');
   try{
    let result:unknown;
    await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.super_admin]);
    try{result=(await db.query<{r:unknown}>(query,[...args])).rows[0].r;}catch(e){result=String(e);}
    expect(JSON.stringify(result)).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
   }
   finally{await db.query('ROLLBACK TO SAVEPOINT writer_after_receipt');await db.query('RELEASE SAVEPOINT writer_after_receipt');}
  }
  // Actual purchase entrypoints: an authorized receipt-scoped call must use
  // explicit dated intent, and inactive staging must never post.
  await db.query("UPDATE public.roles SET permissions=permissions||'\"purchases.manage\"'::jsonb WHERE role IN ('owner','super_admin')");
  const purchaseBefore=(await db.query('SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY p.id)::text) d FROM public.purchases p WHERE branch_id=$1',[ids.branchA])).rows[0].d;
  const purchaseIntent=(actor:string,branch=ids.branchA,date=today)=>as<Record<string,unknown>>(actor,
    "SELECT public.process_fiscal_purchase($1,$2,$3,$4,$5,NULL,$6,'raw_material',$7,NULL,2,10,'credit') r",
    [randomUUID(),branch,date,ids.suppA,ids.whA,'QA-INACTIVE-'+randomUUID(),ids.rm]);
  expect(await purchaseIntent(ids.users.owner,ids.branchA,through)).toMatchObject({success:false,error:'FISCAL_PURCHASE_DATE_UNVERIFIED'});
  expect(await purchaseIntent(ids.users.owner)).toMatchObject({success:false,error:'FISCAL_FRESH_PURCHASE_NOT_READY'});
  expect(await purchaseIntent(ids.users.cashier)).toMatchObject({success:false,error:'NOT_ALLOWED'});
  expect(await purchaseIntent(ids.users.owner,ids.branchB)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
  await db.query('SAVEPOINT purchase_writer_after_receipt');
  try{
   await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
   let result:unknown;
   try{result=(await db.query<{r:unknown}>("SELECT public.process_purchase($1,$2,$3,$4,20,0,0,20,0,'credit','completed',NULL,$5::jsonb) r",
    ['QA-UNBOUND-'+randomUUID(),ids.suppA,ids.branchA,ids.whA,JSON.stringify([{raw_material_id:ids.rm,unit_name:'جم',quantity:2,unit_cost:10}])])).rows[0].r;}catch(e){result=String(e);}
   expect(JSON.stringify(result)).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
  }finally{await db.query('ROLLBACK TO SAVEPOINT purchase_writer_after_receipt');await db.query('RELEASE SAVEPOINT purchase_writer_after_receipt');}
  expect((await db.query('SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY p.id)::text) d FROM public.purchases p WHERE branch_id=$1',[ids.branchA])).rows[0].d).toBe(purchaseBefore);
  // Actual guarded legacy backoffice endpoints share the same receipt boundary.
  // No business row may change even when the requested legacy input would
  // otherwise be accepted. All fixtures are disposable and transaction-scoped.
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['inventory.adjust','inventory.transfer.approve','inventory.transfer.create','production.manage','waste.create','waste.approve','accounting.journal.post','accounting.reconciliation.manage','suppliers.opening_balance.manage','purchases.manage','purchases.delete'])]);
  const backofficeState=async()=>(await db.query(`SELECT
   (SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) FROM public.purchases x WHERE branch_id=$1) purchases,
   (SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) FROM public.inventory x WHERE branch_id=$1) inventory,
   (SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) FROM public.inventory_batches x WHERE branch_id=$1) batches,
   (SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) FROM public.inventory_ledger x WHERE branch_id=$1) ledger,
   (SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) FROM public.raw_material_inventory x WHERE branch_id=$1) raw,
   (SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) FROM public.production_orders x WHERE branch_id=$1) production,
   (SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) FROM public.waste_entries x WHERE branch_id=$1) waste,
   (SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) FROM public.warehouse_transfers x WHERE branch_id=$1) transfers,
   (SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) FROM public.bank_reconciliations x WHERE branch_id=$1) reconciliation,
   (SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) FROM public.supplier_opening_balances x WHERE branch_id=$1) supplier_opening,
   (SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) FROM public.journal_entries x WHERE branch_id=$1) journals
  `,[ids.branchA])).rows[0];
  const beforeBackoffice=await backofficeState();
  for(const [query,args] of [
    ['SELECT public.adjust_raw_stock($1,$2,99,NULL) r',[ids.rm,ids.branchA]],
    ['SELECT public.adjust_stock($1,99,NULL) r',[ids.rows.inventory.own]],
    ['SELECT public.add_inventory_batch($1,$2,$3,3,10,NULL,NULL,NULL,\'opening\',NULL) r',[ids.prodA,ids.whA,ids.branchA]],
    ['SELECT public.create_waste_entry($1,NULL,\'finished_good\',1,10,NULL,NULL,NULL,$2,$3,NULL) r',[ids.branchA,ids.prodA,ids.whA]],
    ['SELECT public.create_production_order($1,$2,$3,1,NULL,$4,NULL) r',[ids.prodA,ids.branchA,ids.whA,today]],
    ['SELECT public.start_production_order($1) r',[ids.rows.production_orders.own]],
    ['SELECT public.complete_production_order($1,NULL) r',[ids.rows.production_orders.own]],
    ['SELECT public.cancel_production_order($1,NULL) r',[ids.rows.production_orders.own]],
    ['SELECT public.approve_warehouse_transfer($1) r',[ids.rows.warehouse_transfers.own]],
    ['SELECT public.receive_purchase_order($1,\'[]\'::jsonb) r',[ids.purchA]],
    ['SELECT public.create_purchase_order($1,$2,$3,\'credit\',NULL,\'[]\'::jsonb,NULL) r',[ids.branchA,ids.suppA,ids.whA]],
    ['SELECT public.update_purchase_order_status($1,\'cancelled\') r',[ids.purchA]],
    ['SELECT public.delete_purchase_invoice($1) r',[ids.purchA]],
    ['SELECT public.post_manual_journal($1,\'QA receipt blocked\',\'[]\'::jsonb) r',[ids.branchA]],
    ['SELECT public.create_bank_reconciliation($1,$2,$3,100) r',[ids.branchA,ids.treasuryBankA,today]],
    ['SELECT public.add_statement_line($1,$2,\'QA receipt blocked\',10,NULL) r',[ids.rows.bank_reconciliations.own,today]],
    ['SELECT public.match_bank_line($1,$2) r',[ids.rows.bank_statement_lines.own,ids.jeA]],
    ['SELECT public.complete_bank_reconciliation($1) r',[ids.rows.bank_reconciliations.own]],
    ['SELECT public.set_supplier_opening_balance($1,$2,25,$3,NULL) r',[ids.suppA,ids.branchA,today]],
    ['SELECT public.seed_opening_balances($1) r',[ids.branchA]]
  ] as const){
    await db.query('SAVEPOINT backoffice_after_receipt');
    try{
      await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.super_admin]);
      let result:unknown;try{result=(await db.query<{r:unknown}>(query,[...args])).rows[0].r;}catch(e){result=String(e);}
      expect(JSON.stringify(result),query).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
    }finally{await db.query('ROLLBACK TO SAVEPOINT backoffice_after_receipt');await db.query('RELEASE SAVEPOINT backoffice_after_receipt');}
  }
  expect(await backofficeState()).toEqual(beforeBackoffice);
  const salesBefore=(await db.query('SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) d FROM public.sales x WHERE branch_id=$1',[ids.branchA])).rows[0].d;
  const offlineItems=JSON.stringify([{product_id:ids.prodA,quantity:1,unit_price:10}]);
  const offlineArgs=['INV-OFF-QA-'+randomUUID(),ids.branchA,ids.whA,ids.users.cashier,offlineItems,ids.shiftA];
  await db.query('SAVEPOINT offline_origin_unbound');
  try{
    await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.cashier]);
    let result:unknown;
    try{result=(await db.query<{r:unknown}>("SELECT public.process_sale($1,$2,$3,NULL,$4,10,0,'fixed',0,0,10,10,'cash','completed',$5::jsonb,$6,NULL,NULL,NULL,1) r",offlineArgs)).rows[0].r;}catch(e){result=String(e);}
    expect(JSON.stringify(result)).toContain('FISCAL_OFFLINE_ORIGINAL_DATE_REQUIRED');
  }finally{await db.query('ROLLBACK TO SAVEPOINT offline_origin_unbound');await db.query('RELEASE SAVEPOINT offline_origin_unbound');}
  expect((await db.query('SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) d FROM public.sales x WHERE branch_id=$1',[ids.branchA])).rows[0].d).toBe(salesBefore);

  // The existing scheduled worker must not bypass the exact receipt route,
  // and topology/settings inputs cannot invalidate immutable prior scope.
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['branches.manage','approvals.override','shifts.close','shifts.close_with_open_orders','shifts.manage'])]);
  const branchState=async()=>(await db.query("SELECT (SELECT md5(jsonb_agg(to_jsonb(b) ORDER BY id)::text) FROM public.branches b WHERE organization_id=$1) branches,(SELECT md5(to_jsonb(bs)::text) FROM public.branch_settings bs WHERE branch_id=$2) settings",[org,ids.branchA])).rows[0];
  const beforeTopology=await branchState();
  for(const [query,args] of [
   ['SELECT public.create_organization_branch($1,\'QA blocked\',NULL,NULL,NULL) r',[org]],
   ['SELECT public.update_branch($1,NULL,NULL,NULL,NULL,false) r',[ids.branchA]],
   ['SELECT public.deactivate_branch($1) r',[ids.branchA]],
   ['SELECT public.delete_branch_cascade($1) r',[ids.branchA]]
  ] as const){
   const result=await as<Record<string,unknown>>(ids.users.super_admin,query,[...args]);
   expect(result,query).toMatchObject({success:false,error:'FISCAL_TOPOLOGY_VERSION_REQUIRED'});
  }
  for(const [query,args,error] of [
    ['UPDATE public.branches SET is_active=false WHERE id=$1',[ids.branchA],'FISCAL_TOPOLOGY_VERSION_REQUIRED'],
    ["UPDATE public.branch_settings SET business_day_end='03:00' WHERE branch_id=$1",[ids.branchA],'FISCAL_BUSINESS_DAY_CONFIG_VERSION_REQUIRED']
  ] as const){
   await db.query('SAVEPOINT direct_scope_after_receipt');
   try{await expect(db.query(query,[...args])).rejects.toThrow(new RegExp(error));}
   finally{await db.query('ROLLBACK TO SAVEPOINT direct_scope_after_receipt');await db.query('RELEASE SAVEPOINT direct_scope_after_receipt');}
  }
  expect(await branchState()).toEqual(beforeTopology);
  await db.query('SAVEPOINT actual_existing_scheduler');
  try{
    const result=(await db.query<{r:{errors:{branch_id:string;error:string}[]}}>("SELECT private.run_due_business_day_closes() r")).rows[0].r;
    expect(result.errors).toEqual(expect.arrayContaining([expect.objectContaining({branch_id:ids.branchA,error:'FISCAL_SCHEDULER_NOT_READY'})]));
    expect(await original()).toBe(digest);
  }finally{await db.query('ROLLBACK TO SAVEPOINT actual_existing_scheduler');await db.query('RELEASE SAVEPOINT actual_existing_scheduler');}
  for(const [query,args] of [
    ['SELECT public.force_close_shift($1,0,NULL) r',[ids.shiftA]],
    ['SELECT public.close_shift_with_open_orders($1,0,NULL) r',[ids.shiftA]]
  ] as const){
   await db.query('SAVEPOINT shift_override_after_receipt');
   try{
    await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.super_admin]);
    let result:unknown;try{result=(await db.query<{r:unknown}>(query,[...args])).rows[0].r;}catch(e){result=String(e);}
    expect(JSON.stringify(result),query).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
   }finally{await db.query('ROLLBACK TO SAVEPOINT shift_override_after_receipt');await db.query('RELEASE SAVEPOINT shift_override_after_receipt');}
  }
  await db.query('SAVEPOINT auto_shift_after_receipt');
  try{
    await db.query('UPDATE public.branch_settings SET auto_close_shift_at_day_end=true WHERE branch_id=$1',[ids.branchA]);
    const result=await as<Record<string,unknown>>(ids.users.super_admin,'SELECT public.try_auto_close_branch_shift($1) r',[ids.branchA]);
    expect(result).toMatchObject({success:false,error:'FISCAL_UNBOUND_WRITER_AFTER_RECEIPT'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT auto_shift_after_receipt');await db.query('RELEASE SAVEPOINT auto_shift_after_receipt');}
  expect(await branchState()).toEqual(beforeTopology);
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['reports.view','reports.costing','reports.financial'])]);
  for(const [query,args] of [
   ['SELECT public.get_period_close_raw_report($1,$2,$2) r',[ids.branchA,through]],
   ['SELECT public.get_period_close_raw_movements($1,$2,$2,\'all\',NULL,0,50) r',[ids.branchA,through]],
   ['SELECT public.get_raw_material_consumption_report($1,$2,$2) r',[ids.branchA,through]],
   ['SELECT public.get_recorded_consumption_report($1,$2,$2,\'\',0,50) r',[ids.branchA,through]],
   ['SELECT public.get_recorded_consumption_breakdown($1,$2,$2,\'product\',\'\',0,50) r',[ids.branchA,through]]
  ] as const){
   await db.query('SAVEPOINT unbound_historic_raw_report');
   try{
    await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
    await expect(db.query(query,[...args])).rejects.toThrow(/FISCAL_PERIOD_OPERATIONAL_REPORT_REQUIRED/);
   }finally{await db.query('ROLLBACK TO SAVEPOINT unbound_historic_raw_report');await db.query('RELEASE SAVEPOINT unbound_historic_raw_report');}
  }
  const dashboardSql="SELECT public.get_dashboard_sales_snapshot($1,$2,$3,$4,$5,'day','Africa/Cairo') r";
  const dashboardArgs=[ids.branchA,oldStart,oldEnd,oldStart,oldEnd];
  for(const [q,args] of [[dashboardSql,dashboardArgs],[dashboardSql,[null,oldStart,oldEnd,oldStart,oldEnd]],['SELECT public.get_current_raw_material_valuation($1) r',[ids.branchA]],['SELECT public.get_raw_material_financial_report($1,$2,$2) r',[ids.branchA,through]]] as const){
   expect((await runAs(db,ids.users.owner,q,[...args])).error).toContain('FISCAL_PERIOD_OPERATIONAL_REPORT_REQUIRED');
  }
  // Service has no JWT user; exact old/new receipt scope still refuses
  // both branch and all-branch legacy reader. Unrelated ordinary branch works.
  for(const branch of [ids.branchA,null,ids.branchB]){
   await db.query('SAVEPOINT report_service_after');try{
    await db.query('RESET app.user_id');await db.query('SET LOCAL ROLE service_role');
    const args=[branch,oldStart,oldEnd,oldStart,oldEnd];
    if(branch===ids.branchB)expect((await db.query(dashboardSql,args)).rows[0].r).toMatchObject({current:expect.any(Object)});
    else await expect(db.query(dashboardSql,args)).rejects.toThrow('FISCAL_PERIOD_OPERATIONAL_REPORT_REQUIRED');
   }finally{await db.query('ROLLBACK TO SAVEPOINT report_service_after');await db.query('RESET ROLE');await db.query('RELEASE SAVEPOINT report_service_after');}
  }
  expect(await original()).toBe(digest);
  const shiftsBefore=(await db.query('SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY s.id)::text) d FROM public.shifts s WHERE branch_id=$1',[ids.branchA])).rows[0].d;
  for(const [query,args] of [
   ['SELECT public.open_shift($1,0,NULL) r',[ids.branchA]],
   ['SELECT public.close_shift($1,0,NULL) r',[ids.shiftA]]
  ] as const){
   await db.query('SAVEPOINT shift_writer_after_receipt');
   try{
    await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.cashier]);
    let result:unknown;try{result=(await db.query<{r:unknown}>(query,[...args])).rows[0].r;}catch(e){result=String(e);}
    expect(JSON.stringify(result)).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
   }finally{await db.query('ROLLBACK TO SAVEPOINT shift_writer_after_receipt');await db.query('RELEASE SAVEPOINT shift_writer_after_receipt');}
  }
  expect((await db.query('SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY s.id)::text) d FROM public.shifts s WHERE branch_id=$1',[ids.branchA])).rows[0].d).toBe(shiftsBefore);
  expect((await db.query('SELECT count(*)::int n FROM public.treasury_transactions WHERE branch_id=$1',[ids.branchA])).rows[0].n).toBe(movementBefore);
  // Actual direct PostgREST-role DML cannot bypass the canonical dated writers.
  // Existing grants and RLS remain in force; no permission has been broadened.
  const directBefore=await db.query("SELECT (SELECT md5(to_jsonb(s)::text) FROM public.sales s WHERE id=$1) sale,(SELECT md5(to_jsonb(p)::text) FROM public.purchases p WHERE id=$2) purchase,(SELECT md5(to_jsonb(i)::text) FROM public.sale_items i WHERE id=$3) item,(SELECT md5(to_jsonb(t)::text) FROM public.treasury_accounts t WHERE id=$4) treasury",[ids.saleA,ids.purchA,ids.rows.sale_items.own,cashAccount]);
  const guard=(await runAs(db,ids.users.super_admin,'SELECT public.fiscal_direct_source_write_allowed($1) r',[ids.branchA]));
  expect(guard.error).toContain('FISCAL_DIRECT_WRITE_REQUIRES_DATED_RPC');
  for(const [query,args] of [
   ['UPDATE public.sales SET subtotal=subtotal WHERE id=$1',[ids.saleA]],
   ['UPDATE public.purchases SET subtotal=subtotal WHERE id=$1',[ids.purchA]],
   ['UPDATE public.sale_items SET quantity=quantity WHERE id=$1',[ids.rows.sale_items.own]],
   ['DELETE FROM public.purchase_items WHERE id=$1',[ids.rows.purchase_items.own]],
   ['UPDATE public.treasury_accounts SET opening_balance=opening_balance+100 WHERE id=$1',[cashAccount]],
   ['INSERT INTO public.sale_items(sale_id,product_id,unit_name,quantity,unit_price,total) VALUES($1,$2,\'piece\',1,20,20)',[ids.saleA,ids.prodA]]
  ] as const){
   const denied=await runAs(db,ids.users.super_admin,query,[...args]);
   expect(denied.rowCount,query).toBe(0);
   if(denied.error)expect(denied.error,query).toMatch(/FISCAL_DIRECT_WRITE_REQUIRES_DATED_RPC|row-level security|permission denied/i);
  }
  expect((await db.query("SELECT (SELECT md5(to_jsonb(s)::text) FROM public.sales s WHERE id=$1) sale,(SELECT md5(to_jsonb(p)::text) FROM public.purchases p WHERE id=$2) purchase,(SELECT md5(to_jsonb(i)::text) FROM public.sale_items i WHERE id=$3) item,(SELECT md5(to_jsonb(t)::text) FROM public.treasury_accounts t WHERE id=$4) treasury",[ids.saleA,ids.purchA,ids.rows.sale_items.own,cashAccount])).rows).toEqual(directBefore.rows);
  const foreign=await runAs(db,ids.users.cashier_b,'SELECT public.fiscal_direct_source_write_allowed($1) r',[ids.branchA]);
  expect(foreign).toMatchObject({rowCount:1,rows:[{r:false}]});expect(foreign.error).toBeUndefined();
  const ordinary=await runAs(db,ids.users.super_admin,'SELECT public.fiscal_direct_source_write_allowed($1) r',[ids.branchB]);
  expect(ordinary).toMatchObject({rowCount:1,rows:[{r:true}]});
  const ordinaryWrite=await runAs(db,ids.users.super_admin,'UPDATE public.treasury_accounts SET opening_balance=opening_balance WHERE id=$1',[ids.treasuryBankB]);
  expect(ordinaryWrite.error).toBeUndefined();expect(ordinaryWrite.rowCount).toBe(1);
  const coverage=(await db.query<{n:number}>("SELECT count(*)::int n FROM private.fiscal_direct_rls_coverage")).rows[0].n;
  expect(coverage).toBeGreaterThanOrEqual(45);
  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_direct_rls_coverage c JOIN pg_policies p ON p.schemaname='public' AND p.tablename=c.table_name AND p.policyname IN ('fiscal_direct_source_insert','fiscal_direct_source_update','fiscal_direct_source_delete') AND p.permissive='RESTRICTIVE' AND p.roles=ARRAY['authenticated']::name[]")).rows[0].n).toBe(coverage*3);
  // Real BYPASSRLS service identity is not an undated fiscal writer.
  async function serviceDml(sql:string,args:unknown[]){
   await db.query('SAVEPOINT direct_service_source');
   try{
    await db.query('SET LOCAL ROLE service_role');
    const result=await db.query(sql,args);return {count:result.rowCount,error:null};
   }catch(error){return {count:0,error:String(error)};}
   finally{await db.query('ROLLBACK TO SAVEPOINT direct_service_source');await db.query('RESET ROLE');await db.query('RELEASE SAVEPOINT direct_service_source');}
  }
  expect((await db.query("SELECT has_table_privilege('service_role','public.treasury_accounts','UPDATE') ok")).rows[0].ok).toBe(true);
  for(const [query,args] of [
   ['UPDATE public.treasury_accounts SET opening_balance=opening_balance+50 WHERE id=$1',[cashAccount]],
   ['UPDATE public.purchases SET subtotal=subtotal WHERE id=$1',[ids.purchA]],
   ['UPDATE public.sale_items SET quantity=quantity WHERE id=$1',[ids.rows.sale_items.own]],
   ['DELETE FROM public.purchase_items WHERE id=$1',[ids.rows.purchase_items.own]],
   ['UPDATE public.purchases SET branch_id=$2 WHERE id=$1',[ids.purchB,ids.branchA]],
   ['UPDATE public.warehouse_transfers SET to_branch_id=$2,to_warehouse_id=$3 WHERE id=$1',[ids.rows.warehouse_transfers.other,ids.branchA,ids.whA]],
   ['UPDATE public.treasury_transactions SET to_account_id=$2 WHERE id=$1',[ids.rows.treasury_transactions.other,cashAccount]]
  ] as const){
   const denied=await serviceDml(query,[...args]);
   expect(denied.count,query).toBe(0);expect(denied.error,query).toContain('FISCAL_SERVICE_WRITE_REQUIRES_DATED_RPC');
  }
  expect(await serviceDml('UPDATE public.treasury_accounts SET opening_balance=opening_balance WHERE id=$1',[ids.treasuryBankB])).toEqual({count:1,error:null});

  // New owner-observed source families share both exact write fences.
  expect((await db.query("SELECT table_name FROM private.fiscal_direct_rls_coverage WHERE table_name=ANY($1::text[]) ORDER BY table_name",[['approval_requests','inventory_unit_entries','raw_material_price_events','supplier_payment_allocations']])).rows.map(x=>x.table_name)).toEqual(['approval_requests','inventory_unit_entries','raw_material_price_events','supplier_payment_allocations']);
  const rawA=randomUUID(),rawB=randomUUID(),unitA=randomUUID(),unitB=randomUUID();
  for(const [raw,unit,branch] of [[rawA,unitA,ids.branchA],[rawB,unitB,ids.branchB]]){
   await db.query("INSERT INTO public.raw_materials(id,code,name,branch_id,default_cost,is_active) VALUES($1,$2,'QA observed scope raw',$3,0,true)",[raw,randomUUID(),branch]);
   await db.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,is_active) VALUES($1,$2,'QA observed scope unit','ready',$3,true)",[unit,randomUUID(),branch]);
  }
  const priceSql="INSERT INTO public.raw_material_price_events(raw_material_id,branch_id,unit_cost,reference_number) VALUES($1,$2,3,'QA service scope price')";
  expect((await serviceDml(priceSql,[rawA,ids.branchA])).error).toContain('FISCAL_SERVICE_WRITE_REQUIRES_DATED_RPC');
  expect((await serviceDml(priceSql,[rawA,ids.branchB])).error).toContain('FISCAL_OBSERVED_SOURCE_RELATION_MISMATCH');
  expect(await serviceDml(priceSql,[rawB,ids.branchB])).toMatchObject({count:1,error:null});
  const entrySql="INSERT INTO public.inventory_unit_entries(unit_id,branch_id,warehouse_id,quantity,unit_cost,entry_type,reference_type) VALUES($1,$2,$3,1,3,'addition','QA')";
  expect((await serviceDml(entrySql,[unitA,ids.branchA,ids.whA])).error).toContain('FISCAL_SERVICE_WRITE_REQUIRES_DATED_RPC');
  expect((await serviceDml(entrySql,[unitA,ids.branchB,ids.whB])).error).toContain('FISCAL_OBSERVED_SOURCE_RELATION_MISMATCH');
  expect(await serviceDml(entrySql,[unitB,ids.branchB,ids.whB])).toMatchObject({count:1,error:null});
  const approvalSql="INSERT INTO public.approval_requests(branch_id,requester_id,action_type,entity_type,entity_id,reason) VALUES($1,$2,'discount','order',$3,'QA branch scope')";
  expect((await runAs(db,ids.users.owner,approvalSql,[ids.branchA,ids.users.owner,ids.rows.orders.own])).error).toContain('FISCAL_DIRECT_WRITE_REQUIRES_DATED_RPC');
  expect((await serviceDml(approvalSql,[ids.branchB,ids.users.cashier_b,ids.rows.orders.own])).error).toContain('FISCAL_OBSERVED_SOURCE_RELATION_MISMATCH');
  expect(await serviceDml(approvalSql,[ids.branchB,ids.users.cashier_b,ids.rows.orders.other])).toMatchObject({count:1,error:null});
  const allocationSql="INSERT INTO public.supplier_payment_allocations(supplier_payment_id,branch_id,supplier_id,target_type,purchase_id,target_reference,event_type,amount,reason_code) VALUES($1,$2,$3,'purchase',$4,'QA fixture allocation','apply',1,'QA')";
  // Existing service ACL does not permit direct allocation INSERT; retain
  // denial instead of granting it only to exercise the fiscal trigger.
  expect((await db.query("SELECT has_table_privilege('service_role','public.supplier_payment_allocations','INSERT') allowed")).rows[0].allowed).toBe(false);
  expect((await serviceDml(allocationSql,[ids.rows.supplier_payments.own,ids.branchA,ids.suppA,ids.purchA])).error).toContain('permission denied');
  expect((await serviceDml(allocationSql,[ids.rows.supplier_payments.own,ids.branchB,ids.suppB,ids.purchB])).error).toContain('permission denied');
  await db.query('SAVEPOINT observed_allocation_relation');try{
   // Exercise the additional relation fence with the owned synthetic DB
   // migration identity, not by widening its original service permissions.
   await expect(db.query(allocationSql,[ids.rows.supplier_payments.own,ids.branchB,ids.suppB,ids.purchB])).rejects.toThrow('FISCAL_OBSERVED_SOURCE_RELATION_MISMATCH');
  }finally{await db.query('ROLLBACK TO SAVEPOINT observed_allocation_relation');await db.query('RELEASE SAVEPOINT observed_allocation_relation');}
  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_direct_rls_coverage c JOIN pg_class rel ON rel.relname=c.table_name JOIN pg_namespace ns ON ns.oid=rel.relnamespace AND ns.nspname='public' JOIN pg_trigger t ON t.tgrelid=rel.oid WHERE t.tgname='fiscal_service_source_write_guard' AND t.tgenabled='O'")).rows[0].n).toBe(coverage);
  expect((await db.query("SELECT has_function_privilege('service_role','private.fiscal_service_source_write_guard()','EXECUTE') ok")).rows[0].ok).toBe(false);
  expect((await db.query("SELECT (SELECT md5(to_jsonb(s)::text) FROM public.sales s WHERE id=$1) sale,(SELECT md5(to_jsonb(p)::text) FROM public.purchases p WHERE id=$2) purchase,(SELECT md5(to_jsonb(i)::text) FROM public.sale_items i WHERE id=$3) item,(SELECT md5(to_jsonb(t)::text) FROM public.treasury_accounts t WHERE id=$4) treasury",[ids.saleA,ids.purchA,ids.rows.sale_items.own,cashAccount])).rows).toEqual(directBefore.rows);
  expect(await original()).toBe(digest);
  expect((await db.query('SELECT private.fiscal_prospective_ready($1) r',[org])).rows[0].r).toBe(false);
 });
});
