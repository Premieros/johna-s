/** Synthetic native current open-work observation, no business action. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success:boolean;ready?:boolean;observed_only?:boolean;error?:string;current_sources?:Array<Record<string,unknown>>;production_observation_authorized?:boolean;verified_open_work_count?:null;blockers?:string[]};
const required=['pos.view','pos.kds_view','shifts.view','inventory.view','warehouses.view','waste.view','approvals.review','purchases.view','purchases.requests','purchases.rfq','purchases.receiving'];
describe.skipIf(!local)('inert private current open-work source inspection',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',other='',branch2='',wh2='',prod2='',hold='',sentLine='',unsentLine='',send='',transfer='',line='',foreign='',request='',rfq='',purchase='',count='',approval='',waste='',retired='',closedOrder='';
 const end='2025-12-31',stamp='2025-12-31T20:00:00Z';
 const tag=()=> 'QA-'+randomUUID().slice(0,12);
 async function ins(sql:string,args:unknown[]){return (await db.query<{id:string}>(sql,args)).rows[0].id;}
 async function inspect(actor:string,o=org){
  await db.query("SELECT set_config('app.user_id',$1,true)",[actor]);
  try{return (await db.query<{result:Result}>('SELECT private.fiscal_inspect_open_work($1,$2) result',[o,end])).rows[0].result;}
  finally{await db.query('RESET app.user_id');}
 }
 async function records(){
  return (await db.query(`SELECT 'order' kind,id,md5(to_jsonb(o)::text) digest FROM public.orders o WHERE id=ANY($1::uuid[])
   UNION ALL SELECT 'line',id,md5(to_jsonb(o)::text) FROM public.order_items o WHERE id=ANY($2::uuid[])
   UNION ALL SELECT 'send',id,md5(to_jsonb(o)::text) FROM public.order_kitchen_sends o WHERE id=$3
   UNION ALL SELECT 'transfer',id,md5(to_jsonb(o)::text) FROM public.warehouse_transfers o WHERE id=ANY($4::uuid[])
   UNION ALL SELECT 'transfer_line',id,md5(to_jsonb(o)::text) FROM public.warehouse_transfer_items o WHERE id=$5
   UNION ALL SELECT 'purchase_request',id,md5(to_jsonb(o)::text) FROM public.purchase_requests o WHERE id=$6
   UNION ALL SELECT 'rfq',id,md5(to_jsonb(o)::text) FROM public.rfqs o WHERE id=$7
   UNION ALL SELECT 'purchase',id,md5(to_jsonb(o)::text) FROM public.purchases o WHERE id=$8
   UNION ALL SELECT 'count',id,md5(to_jsonb(o)::text) FROM public.stock_counts o WHERE id=$9
   UNION ALL SELECT 'approval',id,md5(to_jsonb(o)::text) FROM public.approval_requests o WHERE id=$10
   UNION ALL SELECT 'waste',id,md5(to_jsonb(o)::text) FROM public.waste_entries o WHERE id=$13
   UNION ALL SELECT 'retired',id,md5(to_jsonb(o)::text) FROM public.production_orders o WHERE id=$11
   UNION ALL SELECT 'shift',id,md5(to_jsonb(o)::text) FROM public.shifts o WHERE id=ANY($12::uuid[]) ORDER BY kind,id`,
   [[hold,closedOrder],[sentLine,unsentLine],send,[transfer,foreign],line,request,rfq,purchase,count,approval,retired,[ids.shiftA,ids.shiftB],waste])).rows;
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].id;
  other=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchB])).rows[0].id;
  branch2=await ins("INSERT INTO public.branches(name,organization_id) VALUES('QA open work second branch',$1) RETURNING id",[org]);
  wh2=await ins("INSERT INTO public.warehouses(name,branch_id,is_active) VALUES('QA dest',$1,true) RETURNING id",[branch2]);
  prod2=await ins("INSERT INTO public.products(name,sku,barcode,sale_price,cost_price,branch_id,is_active) VALUES('QA dest product',$1,$1,10,3,$2,true) RETURNING id",[tag(),branch2]);
  await db.query("UPDATE public.roles SET permissions=(permissions-$1::text[]-'production.manage')||$2::jsonb WHERE role='owner'",[required,JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'])]);
  await db.query('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[ids.users.owner,branch2]);
  for(const branch of [ids.branchA,branch2]){
   await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,evidence_revision,first_period_start) VALUES($1,$2,0,$3)',[branch,org,end]);
   await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
    VALUES($1,$2,'closed','2026-01-01T01:00:00Z','2026-01-01T01:00:00Z',$3)`,[branch,end,{success:true,business_day_mode:'fixed_time',window_start:'2025-12-31T06:00:00Z',window_end:'2026-01-01T01:00:00Z',cash_after_outflows:0,payment_methods:[]}]);
  }
  hold=await ins(`INSERT INTO public.orders(order_number,branch_id,order_type,status,cashier_id,kitchen_status,created_at)
   VALUES($1,$2,'dine_in','held',$3,'sent',$4) RETURNING id`,[tag(),ids.branchA,ids.users.cashier,stamp]);
  closedOrder=await ins(`INSERT INTO public.orders(order_number,branch_id,order_type,status,cashier_id,created_at)
   VALUES($1,$2,'dine_in','cancelled',$3,$4) RETURNING id`,[tag(),ids.branchA,ids.users.cashier,stamp]);
  const makeLine=()=>ins(`INSERT INTO public.order_items(order_id,product_id,unit_name,quantity,unit_price,total)
   VALUES($1,$2,'piece',2,10,20) RETURNING id`,[hold,ids.prodA]);
  sentLine=await makeLine();unsentLine=await makeLine();
  send=await ins(`INSERT INTO public.order_kitchen_sends(branch_id,order_id,order_item_id,sent_quantity,sent_at)
   VALUES($1,$2,$3,1,$4) RETURNING id`,[ids.branchA,hold,sentLine,stamp]);
  transfer=await ins(`INSERT INTO public.warehouse_transfers(transfer_number,from_warehouse_id,to_warehouse_id,branch_id,to_branch_id,status,created_at)
   VALUES($1,$2,$3,$4,$5,'pending',$6) RETURNING id`,[tag(),ids.whA,wh2,ids.branchA,branch2,stamp]);
  line=await ins(`INSERT INTO public.warehouse_transfer_items(transfer_id,product_id,destination_product_id,quantity,unit_cost) VALUES($1,$2,$3,3,2) RETURNING id`,[transfer,ids.prodA,prod2]);
  const fwh=await ins("INSERT INTO public.warehouses(name,branch_id,is_active) VALUES('QA foreign second',$1,true) RETURNING id",[ids.branchB]);
  foreign=await ins(`INSERT INTO public.warehouse_transfers(transfer_number,from_warehouse_id,to_warehouse_id,branch_id,to_branch_id,status,created_at)
   VALUES($1,$2,$3,$4,$4,'pending',$5) RETURNING id`,[tag(),ids.whB,fwh,ids.branchB,stamp]);
  request=await ins(`INSERT INTO public.purchase_requests(request_number,branch_id,status,created_at) VALUES($1,$2,'approved',$3) RETURNING id`,[tag(),ids.branchA,stamp]);
  rfq=await ins(`INSERT INTO public.rfqs(rfq_number,branch_id,request_id,status,created_at) VALUES($1,$2,$3,'sent',$4) RETURNING id`,[tag(),ids.branchA,request,stamp]);
  purchase=await ins(`INSERT INTO public.purchases(invoice_number,supplier_id,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at)
   VALUES($1,$2,$3,$4,100,0,0,100,0,'credit','partial',$5) RETURNING id`,[tag(),ids.suppA,ids.branchA,ids.whA,stamp]);
  count=await ins(`INSERT INTO public.stock_counts(branch_id,warehouse_id,count_type,status,created_at) VALUES($1,$2,'partial','approved',$3) RETURNING id`,[ids.branchA,ids.whA,stamp]);
  approval=await ins(`INSERT INTO public.approval_requests(branch_id,requester_id,action_type,entity_type,entity_id,reason,status,created_at,expires_at)
   VALUES($1,$2,'discount','order',$3,'QA approval history','approved',$4,$4) RETURNING id`,[ids.branchA,ids.users.cashier,hold,stamp]);
  const wasteCat=(await db.query<{id:string}>("SELECT id FROM public.waste_categories WHERE is_active ORDER BY id LIMIT 1")).rows[0].id;
  waste=await ins(`INSERT INTO public.waste_entries(branch_id,waste_category_id,waste_type,product_id,warehouse_id,quantity,unit_cost,status,created_at)
   VALUES($1,$2,'damaged',$3,$4,1,3,'pending',$5) RETURNING id`,[ids.branchA,wasteCat,ids.prodA,ids.whA,stamp]);
  retired=await ins(`INSERT INTO public.production_orders(order_number,product_id,branch_id,warehouse_id,quantity,status,created_at)
   VALUES($1,$2,$3,$4,1,'planned',$5) RETURNING id`,[tag(),ids.prodA,ids.branchA,ids.whA,stamp]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('requires exact owner and separate operational permissions; never app executable',async ctx=>{
  if(!available)return ctx.skip();expect(await inspect(ids.users.owner)).toEqual({success:false,error:'FISCAL_OPEN_WORK_AUTH_REQUIRED'});
  expect(await inspect(ids.users.super_admin)).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect(await inspect(ids.users.owner,other)).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect((await db.query("SELECT has_function_privilege('authenticated','private.fiscal_inspect_open_work(uuid,date)','EXECUTE') auth,has_function_privilege('anon','private.fiscal_inspect_open_work(uuid,date)','EXECUTE') anon,has_function_privilege('service_role','private.fiscal_inspect_open_work(uuid,date)','EXECUTE') service")).rows[0]).toEqual({auth:false,anon:false,service:false});
  await db.query('UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role=\'owner\'',[JSON.stringify(required)]);
 });
 it('actual inspection records current pending sources once, exact sent/unsent and transfer endpoints, no historical certification or automatic action',async ctx=>{
  if(!available)return ctx.skip();const before=await records(),r=await inspect(ids.users.owner);
  expect(r).toMatchObject({success:true,ready:false,observed_only:true,production_observation_authorized:false,verified_open_work_count:null});
  const rows=r.current_sources!;const find=(id:string)=>rows.find(x=>x.id===id);
  expect(find(ids.shiftA)).toMatchObject({kind:'shift',current_status:'open',historical_status_verified:false,observed_created_work_date:null});
  expect(find(hold)).toMatchObject({kind:'order',current_status:'held',current_kitchen_status:'sent',observed_created_work_date:end,historical_status_verified:false});
  const children=find(hold)?.child_sources as Array<Record<string,unknown>>;
  expect(children.find(x=>x.id===sentLine)).toMatchObject({recorded_quantity:2,sent_sources:[{id:send,recorded_sent_quantity:1}],blocker:'ORDER_SEND_CURRENT_OBSERVATION'});
  expect(children.find(x=>x.id===unsentLine)).toMatchObject({sent_sources:[],blocker:'ORDER_SEND_EVIDENCE_UNRECORDED'});
  expect(rows.filter(x=>x.id===transfer)).toHaveLength(1);
  expect(find(transfer)).toMatchObject({kind:'warehouse_transfer',destination_branch_id:branch2,source_warehouse_id:ids.whA,destination_warehouse_id:wh2,verified_remaining_obligation:null,
    child_sources:[{id:line,source_product_id:ids.prodA,destination_product_id:prod2,recorded_quantity:3}]});
  expect(find(request)).toMatchObject({kind:'purchase_request',current_status:'approved'});
  expect(find(rfq)).toMatchObject({kind:'rfq',current_status:'sent'});
  expect(find(purchase)).toMatchObject({kind:'purchase',current_status:'partial'});
  expect(find(count)).toMatchObject({kind:'stock_count',current_status:'approved'});
  expect(find(waste)).toMatchObject({kind:'waste',current_status:'pending'});
  expect(find(approval)).toMatchObject({kind:'approval',current_status:'approved',blocker:'UNCONSUMED_APPROVAL_CURRENT'});
  for(const x of [retired,foreign,closedOrder,ids.shiftB])expect(find(x)).toBeUndefined();
  expect(r.blockers).toContain('FISCAL_OFFLINE_DEVICE_QUEUE_UNVERIFIED');
  expect(await inspect(ids.users.owner)).toEqual(r);expect(await records()).toEqual(before);
  await db.query(`UPDATE public.roles SET permissions=permissions||'["production.manage"]'::jsonb WHERE role='owner'`);
  const withRetired=await inspect(ids.users.owner);
  expect(withRetired).toMatchObject({ready:false,production_observation_authorized:true});
  expect(withRetired.current_sources!.find(x=>x.id===retired)).toMatchObject({kind:'retired_production',blocker:'RETIRED_PRODUCTION_OBLIGATION_REVIEW',historical_status_verified:false});
  expect(await records()).toEqual(before);
  expect((await db.query('SELECT private.fiscal_stage_ready($1) ready',[org])).rows[0].ready).toBe(false);
  expect((await db.query('SELECT count(*)::int n FROM private.fiscal_verified_branch_packet')).rows[0].n).toBe(0);
 });
});