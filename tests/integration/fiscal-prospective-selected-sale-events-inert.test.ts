/** Disposable native exact direct-sale and full-refund event witnesses, no production or runtime activation. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {attachRawComponentToUnit} from './componentTestFixtures';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local).each([{late:false},{late:true}])('inert selected sale tender and refund receipt projection $late',({late})=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',receipt='',oldSale='',oldClose='',today='',through='',oldStart:Date,oldEnd:Date,todayStart:Date;
 let product='',unit='',legacyInvoice='';
 async function allocate(){
  const rawBefore=(await db.query("SELECT next_value::text FROM public.document_sequences WHERE seq_type='sale'")).rows[0].next_value;
  const r=await runAsPersist(db,ids.users.cashier,'SELECT public.next_fiscal_pos_sale_number($1,$2,NULL) r',[ids.branchA,ids.shiftA]);
  expect(r.error).toBeUndefined();expect(r.rows[0].r).toMatchObject({success:true,number:expect.any(String)});
  const v=r.rows[0].r as {success:boolean;number:string;raw:number;original_workday_bound?:boolean;fiscal_work_date?:string};
  expect(String(v.raw)).toBe(rawBefore);
  const issued=(await db.query("SELECT branch_id,shift_id,receipt_id,invoice_number FROM private.fiscal_online_sale_ticket WHERE invoice_number=$1",[v.number])).rows;
  if(receipt)expect(issued).toEqual([{branch_id:ids.branchA,shift_id:ids.shiftA,receipt_id:receipt,invoice_number:v.number}]);
  else expect(issued).toEqual([]);
  return v;
 }
 async function asOwner<T>(sql:string,args:unknown[]):Promise<T>{
  await db.query('SAVEPOINT qa_owner_read');
  await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
  try{return (await db.query<{r:T}>(sql,args)).rows[0].r;}
  catch(error){await db.query('ROLLBACK TO SAVEPOINT qa_owner_read');throw error;}
  finally{await db.query('RESET app.user_id');await db.query('RELEASE SAVEPOINT qa_owner_read');}
 }
 async function observe(saleId:string,kind:string,day:string,old:boolean){
  return asOwner<Record<string,unknown>>('SELECT private.fiscal_observe_selected_sale_event($1,$2,$3,$4,$5,$6) r',[org,ids.branchA,saleId,kind,day,old]);
 }
 async function pin(saleId:string,kind:string,day:string,old:boolean,captured?:Date){
  const o=await observe(saleId,kind,day,old);
  expect(o,JSON.stringify(o)).toMatchObject({success:true,source_digest:expect.any(String)});
  await db.query(`INSERT INTO private.fiscal_prospective_sale_event_pin(receipt_id,branch_id,sale_id,event_kind,effective_date,source_payload,source_digest,captured_at)
   VALUES($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamptz,statement_timestamp()))`,[receipt,ids.branchA,saleId,kind,day,o.source,o.source_digest,captured??null]);return o.source;
 }
 async function read(saleId:string,from:string,to=from){
  return asOwner<Record<string,unknown>>('SELECT private.fiscal_prospective_selected_sale_read($1,$2,$3,$4,$5,$6) r',[org,ids.branchA,receipt,saleId,from,to]);
 }
 async function attemptSale(split:boolean,invoice:string,key:string,direct=false){
  const items=JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]);
  const tail=`p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
   p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,
   ${split?"p_payments := $4::jsonb":"p_paid_amount := 20,p_payment_method := 'cash'"},p_status := 'completed',p_items := $5::jsonb,p_shift_id := $6,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL`;
  const fn=split?'process_sale_split':'process_sale';
  const boundTail=split?tail:tail.replace('$5','$4').replace('$6','$5');
  const sql='SELECT public.'+fn+(direct?'':'_idempotent')+'('+(direct?'':'p_client_operation_key := $'+(split?7:6)+',')+boundTail+') r';
  const args=split?[invoice,ids.branchA,ids.whA,JSON.stringify([{payment_method:'cash',amount:5},{payment_method:'card',amount:15}]),items,ids.shiftA]:[invoice,ids.branchA,ids.whA,items,ids.shiftA];
  if(!direct)args.push(key);
  const r=await runAsPersist(db,ids.users.cashier,sql,args);
  expect(r.error).toBeUndefined();return r.rows[0].r as {success:boolean;sale_id:string;error?:string;idempotent_replay?:boolean};
 }
 async function sell(split:boolean){
  const n=await allocate();if(receipt)expect(n).toMatchObject({original_workday_bound:true,fiscal_work_date:today});
  const key='sale:'+randomUUID(),v=await attemptSale(split,n.number,key);
  expect(v,JSON.stringify(v)).toMatchObject({success:true,sale_id:expect.any(String)});
  if(receipt){
   expect(await attemptSale(split,n.number,key)).toMatchObject({success:true,sale_id:v.sale_id,idempotent_replay:true});
   expect(await attemptSale(split,n.number,'sale:'+randomUUID())).toMatchObject({success:false,error:'FISCAL_ONLINE_ORIGINAL_ATTEMPT_REQUIRED'});
   await db.query('SAVEPOINT committed_ticket_source_changed');
   await db.query("UPDATE public.business_day_state SET updated_at=updated_at+interval '1 second' WHERE branch_id=$1",[ids.branchA]);
   expect(await attemptSale(split,n.number,key)).toMatchObject({success:true,sale_id:v.sale_id,idempotent_replay:true});
   await db.query('ROLLBACK TO SAVEPOINT committed_ticket_source_changed');
  }
  return v.sale_id;
 }
 async function fullRefund(id:string){
  const row=(await db.query<{id:string;invoice:string}>("SELECT i.id,s.invoice_number invoice FROM public.sale_items i JOIN public.sales s ON s.id=i.sale_id WHERE s.id=$1",[id])).rows[0];
  const reason='QA exact full refund',items=[{sale_item_id:row.id,quantity:1}];
  const request=await runAsPersist(db,ids.users.cashier,'SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) r',['refund','sale',id,JSON.stringify({items,reason,refund_total:20,invoice_number:row.invoice}),reason]);
  expect(request.error).toBeUndefined();expect(request.rows[0].r).toMatchObject({success:true,request_id:expect.any(String)});
  const decision=await runAsPersist(db,ids.users.super_admin,'SELECT public.decide_manager_approval($1,true,$2) r',[(request.rows[0].r as {request_id:string}).request_id,'QA independent approval']);
  expect(decision.error).toBeUndefined();expect(decision.rows[0].r).toMatchObject({success:true,status:'approved'});
  const r=await runAsPersist(db,ids.users.cashier,'SELECT public.process_refund($1,$2::jsonb,$3) r',[id,JSON.stringify(items),reason]);expect(r.error).toBeUndefined();expect(r.rows[0].r,JSON.stringify(r.rows[0].r)).toMatchObject({success:true,refunded_amount:20,fully_refunded:true});
  if(receipt)expect((await db.query("SELECT status FROM private.fiscal_manager_approval_event WHERE request_id=$1 ORDER BY committed_revision",[(request.rows[0].r as {request_id:string}).request_id])).rows).toEqual([{status:'pending'},{status:'approved'},{status:'consumed'}]);
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');await db.query("SET LOCAL TIME ZONE 'Africa/Cairo'");ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','accounting.treasury.transfer'])]);
  await db.query("UPDATE public.roles SET permissions=COALESCE(permissions,'[]'::jsonb)||'[\"sales.refund.create\"]'::jsonb WHERE role='cashier' AND NOT COALESCE(permissions,'[]'::jsonb) ? 'sales.refund.create'");
  await db.query("UPDATE public.branch_settings SET business_day_mode='fixed_time',business_day_start=$2::time,business_day_end='23:59:59' WHERE branch_id=$1",[ids.branchA,late?'23:59:59':'00:00']);
  const dates=(await db.query<{today:string;through:string;old_start:Date;old_end:Date;today_start:Date}>(`
   WITH d AS (SELECT (now() AT TIME ZONE 'Africa/Cairo')::date-CASE WHEN $1::boolean THEN 1 ELSE 0 END work_date,
    CASE WHEN $1::boolean THEN time '23:59:59' ELSE time '00:00' END start_time)
   SELECT work_date::text today,(work_date-1)::text through,
    (((work_date-1)+start_time) AT TIME ZONE 'Africa/Cairo') old_start,
    ((work_date+start_time) AT TIME ZONE 'Africa/Cairo')-CASE WHEN $1::boolean THEN interval '0 seconds' ELSE interval '1 second' END old_end,
    ((work_date+start_time) AT TIME ZONE 'Africa/Cairo') today_start FROM d`,[late])).rows[0];
  today=dates.today;through=dates.through;oldStart=dates.old_start;oldEnd=dates.old_end;todayStart=dates.today_start;
  await db.query("UPDATE public.shifts SET opened_at=$2,status='open',closed_at=NULL WHERE id=$1",[ids.shiftA,todayStart]);
  await db.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at) VALUES($1,$2,$3,now()) ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[ids.branchA,today,oldEnd]);
  await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0)',[ids.branchA,org,through]);
  product=randomUUID();unit=randomUUID();
  await db.query('UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2',[ids.whA,ids.branchA]);
  await db.query('INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,$3,10,20,true)',[product,'QA selected event product',ids.branchA]);
  await db.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA event unit','ready',$3,10,20,true)",[unit,'QA-EVENT-'+unit,ids.branchA]);
  await db.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[product,unit]);
  await db.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,10,10)',[unit,ids.branchA,ids.whA]);
  await attachRawComponentToUnit(db,unit,ids.branchA,ids.whA,10,10);await db.query('UPDATE public.settings SET tax_enabled=false,tax_rate=0');
  // Generate real canonical old source in isolated fixture, then assign the
  // synthetic pre-cutoff date to it before pinning (never a live historical repair).
  oldSale=await sell(false);
  legacyInvoice=(await allocate()).number;
  const oldAt=new Date(oldStart.getTime()+12*60*60*1000);
  await db.query('UPDATE public.sales SET created_at=$2 WHERE id=$1',[oldSale,oldAt]);
  await db.query("UPDATE public.shift_operations SET created_at=$2 WHERE reference_id=$1 AND reference_type='sale'",[oldSale,oldAt]);
  await db.query("UPDATE public.journal_entries SET entry_date=$2,created_at=$3 WHERE reference_id=$1 AND reference_type='sale'",[oldSale,through,oldAt]);
  await db.query("UPDATE public.journal_entry_lines SET created_at=$2 WHERE journal_entry_id IN(SELECT id FROM public.journal_entries WHERE reference_id=$1 AND reference_type='sale')",[oldSale,oldAt]);
  await db.query("UPDATE public.inventory_unit_entries SET created_at=$2 WHERE reference_id=$1 AND reference_type='sale'",[oldSale,oldAt]);
  oldClose=(await db.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot)
   VALUES($1,$2,'closed',$3,$3,jsonb_build_object('business_day_mode','fixed_time','window_start',$4::timestamptz,'window_end',$3::timestamptz,
   'cash_after_outflows',20,'payment_methods',jsonb_build_array(jsonb_build_object('method','card','sales_total',0)),
   'sales_details',jsonb_build_array(jsonb_build_object('sale_id',$5::uuid)))) RETURNING id`,[ids.branchA,through,oldEnd,oldStart,oldSale])).rows[0].id;
  const digest=(await db.query<{d:string}>('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose])).rows[0].d;
  const cap=(await db.query<{id:string}>(`INSERT INTO private.fiscal_prospective_capture(organization_id,request_id,owner_id,through_date,branch_revisions,boundaries,captured_at)
  VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,[org,randomUUID(),ids.users.owner,through,{[ids.branchA]:0},{[ids.branchA]:{qa_fixture:true}},oldStart])).rows[0].id;
  receipt=(await db.query<{id:string}>(`INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings)
   VALUES($1,$2,$3,$4,$5,$6,$7,'{}'::jsonb,$8) RETURNING id`,[org,cap,randomUUID(),ids.users.owner,through,{[ids.branchA]:1},
   {[ids.branchA]:{daily_close_id:oldClose,digest,window_start:oldStart.toISOString(),window_end:oldEnd.toISOString(),confirmed_new_start:today}},
   {[ids.branchA]:{cash:{new_reporting_opening:0},card:{new_reporting_opening:0},bank:{new_reporting_opening:0}}}])).rows[0].id;
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('keeps old captured invoice intact, separates actual current sale and full cash/split refund, refuses missing and cross-period sources',async ctx=>{
  if(!available)return ctx.skip();
  await pin(oldSale,'sale',through,true,oldEnd);
  const frozen=await read(oldSale,through);
  expect(frozen,JSON.stringify(frozen)).toMatchObject({success:true,ready:false,period_side:'old',complete_period_report:false,recorded_net:20,recorded_cash:20,recorded_card:0,recorded_cogs:10});
  expect(await read(oldSale,through,today)).toMatchObject({success:false,error:'FISCAL_PERIOD_CROSS_CUTOFF'});
  expect(await read(oldSale,today)).toMatchObject({success:false,error:'FISCAL_SALES_EVENT_UNPINNED',recorded_event:null});
  // Inactive defaults are preserved in deployed source. Only disposable
  // native rollback transaction enables the existing independently tested stages.
  for(const name of ['fiscal_stage_ready','fiscal_sale_stage_ready','fiscal_split_sale_stage_ready','fiscal_refund_stage_ready','fiscal_split_refund_stage_ready','fiscal_manager_approval_ready']){
   await db.query('CREATE OR REPLACE FUNCTION private.'+name+'(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$');
  }
  const beforeSales=(await db.query("SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) d FROM public.sales s WHERE branch_id=$1",[ids.branchA])).rows[0].d;
  expect(await attemptSale(false,legacyInvoice,'sale:'+randomUUID())).toMatchObject({success:false,error:'FISCAL_ONLINE_ORIGINAL_WORKDAY_REQUIRED'});
  expect(await attemptSale(true,legacyInvoice,'sale:'+randomUUID())).toMatchObject({success:false,error:'FISCAL_ONLINE_ORIGINAL_WORKDAY_REQUIRED'});
  const denied=await runAsPersist(db,ids.users.cashier_b,'SELECT public.next_fiscal_pos_sale_number($1,$2,NULL) r',[ids.branchA,ids.shiftA]);
  expect(denied.error).toBeUndefined();expect(denied.rows[0].r).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
  const wrongShift=await runAsPersist(db,ids.users.cashier,'SELECT public.next_fiscal_pos_sale_number($1,$2,NULL) r',[ids.branchA,ids.shiftB]);
  expect(wrongShift.error).toBeUndefined();expect(wrongShift.rows[0].r).toMatchObject({success:false,error:'FISCAL_ONLINE_RELOAD_WORKDAY'});
  await db.query('SAVEPOINT colliding_number');
  const next=(await db.query("SELECT COALESCE((SELECT NULLIF(btrim(store_name),'') FROM public.settings LIMIT 1),'POS')||'-'||lpad(next_value::text,5,'0') number FROM public.document_sequences WHERE seq_type='sale'")).rows[0].number;
  await db.query("INSERT INTO public.sales(invoice_number,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status) VALUES($1,$2,$3,0,0,0,0,0,'cash','completed')",[next,ids.branchA,ids.whA]);
  const collision=await runAsPersist(db,ids.users.cashier,'SELECT public.next_fiscal_pos_sale_number($1,$2,NULL) r',[ids.branchA,ids.shiftA]);
  expect(collision.error).toBeUndefined();expect(collision.rows[0].r).toMatchObject({success:false,error:'FISCAL_ONLINE_NUMBER_CONFLICT'});
  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_online_sale_ticket WHERE branch_id=$1 AND invoice_number=$2",[ids.branchA,next])).rows[0].n).toBe(0);
  await db.query('ROLLBACK TO SAVEPOINT colliding_number');

  expect((await db.query("SELECT has_function_privilege('anon','public.next_fiscal_pos_sale_number(uuid,uuid,uuid)','EXECUTE') anon,has_function_privilege('authenticated','public.next_fiscal_pos_sale_number(uuid,uuid,uuid)','EXECUTE') allowed,has_function_privilege('service_role','public.next_fiscal_pos_sale_number(uuid,uuid,uuid)','EXECUTE') service")).rows[0]).toEqual({anon:false,allowed:true,service:false});

  const directTicket=await allocate();expect(directTicket.original_workday_bound).toBe(true);
  expect(await attemptSale(false,directTicket.number,'sale:'+randomUUID(),true)).toMatchObject({success:false,error:'FISCAL_ONLINE_ORIGINAL_WORKDAY_REQUIRED'});
  await db.query('SAVEPOINT stale_workday_ticket');
  const stale=await allocate();
  await db.query("UPDATE public.business_day_state SET updated_at=updated_at+interval '1 second' WHERE branch_id=$1",[ids.branchA]);
  expect(await attemptSale(false,stale.number,'sale:'+randomUUID())).toMatchObject({success:false,error:'FISCAL_ONLINE_RELOAD_WORKDAY'});
  await db.query('ROLLBACK TO SAVEPOINT stale_workday_ticket');
  expect((await db.query("SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) d FROM public.sales s WHERE branch_id=$1",[ids.branchA])).rows[0].d).toBe(beforeSales);
  for(const split of [false,true]){
   const id=await sell(split);
   expect(await read(id,today)).toMatchObject({success:false,error:'FISCAL_SALES_EVENT_UNPINNED'});
   const saleSource=await pin(id,'sale',today,false);
   expect(saleSource).toMatchObject({original_workday_source:expect.objectContaining({work_date:today,receipt_id:receipt})});
   if(late)expect((await db.query("SELECT (created_at AT TIME ZONE 'Africa/Cairo')::date::text actual_date FROM public.sales WHERE id=$1",[id])).rows[0].actual_date).not.toBe(today);

   const before=await read(id,today);
   expect(before,JSON.stringify(before)).toMatchObject({success:true,period_side:'new',recorded_net:20,recorded_cash:split?5:20,recorded_card:split?15:0,recorded_cogs:10});
   await fullRefund(id);
   expect(await read(id,today)).toMatchObject({success:false,error:'FISCAL_SALES_REFUND_EVENT_UNPINNED'});
   const refundSource=await pin(id,'refund',today,false);
   const after=await read(id,today);
   expect(after,JSON.stringify(after)).toMatchObject({success:true,period_side:'new',recorded_net:0,recorded_cash:0,recorded_card:0,recorded_cogs:0,events:[saleSource,refundSource]});
   expect(await read(oldSale,through)).toEqual(frozen);
  }
  await db.query('SAVEPOINT unpinned_old_refund');
  try{
   await db.query("INSERT INTO public.shift_operations(shift_id,operation_type,amount,payment_method,reference_type,reference_id,created_by,created_at) VALUES($1,'refund',20,'cash','refund',$2,$3,$4)",[ids.shiftA,oldSale,ids.users.cashier,oldEnd]);
   expect(await read(oldSale,through)).toMatchObject({success:false,error:'FISCAL_SALES_REFUND_EVENT_UNPINNED'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT unpinned_old_refund');await db.query('RELEASE SAVEPOINT unpinned_old_refund');}
  // Explicitly verify mutable historical sale totals/status are not used.
  await db.query("UPDATE public.sales SET paid_amount=0,refunded_amount=20,status='returned' WHERE id=$1",[oldSale]);
  expect(await read(oldSale,through)).toEqual(frozen);
  expect((await db.query("SELECT has_function_privilege('authenticated','private.fiscal_prospective_selected_sale_read(uuid,uuid,uuid,uuid,date,date)','EXECUTE') a,has_function_privilege('service_role','private.fiscal_prospective_selected_sale_read(uuid,uuid,uuid,uuid,date,date)','EXECUTE') s")).rows[0]).toEqual({a:false,s:false});
  expect((await db.query('SELECT private.fiscal_prospective_ready($1) r',[org])).rows[0].r).toBe(false);
 });
});
