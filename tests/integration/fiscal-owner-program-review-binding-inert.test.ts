import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {attachRawComponentToUnit} from './componentTestFixtures';
import {installApprovedRawWriterFixture} from './approvedRawWriterFixture';
import {canImpersonate,runAs,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl(),local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const committedEnabled=local&&(process.env.GITHUB_ACTIONS==='true'&&process.env.CI==='true'||process.env.QA_FISCAL_DISPOSABLE_REFUND==='true');
describe.skipIf(!local).each(committedEnabled?['transaction','committed'] as const:['transaction'] as const)('actual owner recorded source bundle and explicit final review binding (%s)',mode=>{
 const database='qa_fiscal_refund_'+randomUUID().replace(/-/g,'');let control:pg.Client|undefined,created=false;let testDatabaseUrl=url!;
 const restart=async()=>{await db.query("COMMIT; BEGIN; SET LOCAL timezone='Africa/Cairo'");};
 let db:pg.Client,ids:RlsIds,available=false,org='',cashId='',cashName='';
 let start='',end='',opening='';
 beforeAll(async()=>{let isolated=url!;if(mode==='committed'){const source=new URL(url!);const sourceName=decodeURIComponent(source.pathname.slice(1));expect(sourceName).toMatch(/^[a-zA-Z0-9_-]+$/);const maintenance=new URL(url!);maintenance.pathname=sourceName==='postgres'?'/template1':'/postgres';control=openDb(maintenance.toString());await control.connect();await control.query('CREATE DATABASE '+database+' TEMPLATE "'+sourceName+'"');created=true;source.pathname='/'+database;isolated=source.toString();}testDatabaseUrl=isolated;db=openDb(isolated);await db.connect();await db.query("BEGIN; SET LOCAL timezone='Africa/Cairo'");await installApprovedRawWriterFixture(db,url!);ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  const dates=(await db.query("SELECT (date_trunc('month',d)-interval '1 month')::date::text start,(date_trunc('month',d)::date-1)::text stop,date_trunc('month',d)::date::text opening,d::text today FROM (SELECT (statement_timestamp() AT TIME ZONE 'Africa/Cairo')::date d)x")).rows[0];start=dates.start;end=dates.stop;opening=dates.opening;
  await db.query("INSERT INTO public.branch_settings(branch_id,currency,business_day_mode,business_day_start,business_day_end) VALUES($1,'EGP','fixed_time','00:00','00:00') ON CONFLICT(branch_id) DO UPDATE SET currency='EGP',business_day_mode=excluded.business_day_mode,business_day_start=excluded.business_day_start,business_day_end=excluded.business_day_end",[ids.branchA]);
  await db.query("INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at) VALUES($1,$2,transaction_timestamp(),transaction_timestamp()) ON CONFLICT(branch_id) DO UPDATE SET business_date=excluded.business_date,started_at=excluded.started_at,updated_at=excluded.updated_at",[ids.branchA,dates.today]);
  org=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','accounting.treasury.transfer','shifts.report.shift','shifts.day_close','customers.view','suppliers.view','inventory.view','raw_materials.view','inventory.ledger.view','warehouses.view','reports.costing','pos.view','pos.kds_view','shifts.view','waste.view','approvals.review','purchases.view','purchases.requests','purchases.rfq','purchases.receiving','production.manage'])]);
  const a=(await db.query<{id:string;account_name:string}>("SELECT id,account_name FROM public.treasury_accounts WHERE branch_id=$1 AND account_type='cash' AND scope='branch' AND is_active ORDER BY is_primary DESC,id LIMIT 1",[ids.branchA])).rows[0];cashId=a.id;cashName=a.account_name;
  const times=(await db.query("SELECT ($1::date::timestamp AT TIME ZONE 'Africa/Cairo') ws,($2::date::timestamp AT TIME ZONE 'Africa/Cairo') we",[end,opening])).rows[0];
  await db.query("INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot) VALUES($1,$2,'closed',$3,$3,$4::jsonb)",[ids.branchA,end,times.we,JSON.stringify({success:true,business_day_mode:'fixed_time',window_start:(times.ws as Date).toISOString(),window_end:(times.we as Date).toISOString(),cash_after_outflows:18.45,cash_sales:18.45,currency:'EGP',payment_methods:[{method:'card',sales_total:12}]})]);
  // Current fixture includes a new-period open shift; add a prior-origin shift as a separate outstanding item.
  // The source is left open, never force-closed, and is rolled back with the synthetic test transaction.
  if(mode==='transaction')await db.query("INSERT INTO public.shifts(branch_id,cashier_id,opened_at,created_at,status,opening_amount) VALUES($1,$2,$3::timestamptz-interval '1 hour',$3::timestamptz-interval '1 hour','open',0)",[ids.branchA,ids.users.owner,times.we]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}if(control){if(created)await control.query('DROP DATABASE '+database);await control.end();}});
 it('prepares actual program source evidence and binds the exact owner-reviewed external card proposal, never seals',async ctx=>{
  if(!available)return ctx.skip();
  const owner=ids.users.owner;
  async function write(sql:string,args:unknown[],actor=owner){const r=await runAsPersist(db,actor,sql,args);expect(r.error).toBeUndefined();return r.rows[0]?.r as Record<string,unknown>;}
  async function read(sql:string,args:unknown[],actor=owner){const r=await runAs(db,actor,sql,args);expect(r.error).toBeUndefined();return r.rows[0]?.r as Record<string,unknown>;}
  const recorded=await write('SELECT public.process_treasury_deposit($1,$2,$3,$4) r',[ids.branchA,cashId,9,'QA recorded before review']);
  expect(recorded,JSON.stringify(recorded)).toMatchObject({success:true});
  const product=randomUUID(),unit=randomUUID();
  await db.query("UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2",[ids.whA,ids.branchA]);
  await db.query("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,'QA owner source sale',$2,10,20,true)",[product,ids.branchA]);
  await db.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA owner sale unit','ready',$3,10,20,true)",[unit,randomUUID(),ids.branchA]);
  await db.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[product,unit]);
  await db.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,10,10)',[unit,ids.branchA,ids.whA]);
  await attachRawComponentToUnit(db,unit,ids.branchA,ids.whA,10,10);await db.query('UPDATE public.settings SET tax_enabled=false,tax_rate=0');
  const saleNumber=await write('SELECT public.next_fiscal_pos_sale_number($1,$2,NULL) r',[ids.branchA,ids.shiftA],ids.users.cashier);
  expect(saleNumber).toMatchObject({success:true,number:expect.any(String)});
  const actualSale=await write(`SELECT public.process_sale_split_idempotent(p_client_operation_key := $7,p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
    p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,p_payments := $4::jsonb,p_status := 'completed',p_items := $5::jsonb,p_shift_id := $6,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,[saleNumber.number,ids.branchA,ids.whA,JSON.stringify([{payment_method:'cash',amount:5},{payment_method:'card',amount:15}]),JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]),ids.shiftA,'sale:'+randomUUID()],ids.users.cashier);
  expect(actualSale,JSON.stringify(actualSale)).toMatchObject({success:true,sale_id:expect.any(String)});
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='cashier'",[JSON.stringify(['pos.discount'])]);
  await db.query("UPDATE public.branch_settings SET tax_enabled=true,tax_rate=10 WHERE branch_id=$1",[ids.branchA]);
  const taxSaleNumber=await write('SELECT public.next_fiscal_pos_sale_number($1,$2,NULL) r',[ids.branchA,ids.shiftA],ids.users.cashier);
  const taxSale=await write(`SELECT public.process_sale_split_idempotent(p_client_operation_key := $7,p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
    p_subtotal := 20,p_discount_amount := 2,p_discount_type := 'amount',p_tax_amount := 1.8,p_bonus_amount := 0,p_total := 19.8,p_payments := $4::jsonb,p_status := 'completed',p_items := $5::jsonb,p_shift_id := $6,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,[taxSaleNumber.number,ids.branchA,ids.whA,JSON.stringify([{payment_method:'cash',amount:5},{payment_method:'card',amount:14.8}]),JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]),ids.shiftA,'sale:'+randomUUID()],ids.users.cashier);
  expect(taxSale,JSON.stringify(taxSale)).toMatchObject({success:true,sale_id:expect.any(String)});
  await db.query("UPDATE public.branch_settings SET tax_enabled=false,tax_rate=0 WHERE branch_id=$1",[ids.branchA]);
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='cashier'",[JSON.stringify(['sales.refund.create'])]);
  const refundSaleNumber=await write('SELECT public.next_fiscal_pos_sale_number($1,$2,NULL) r',[ids.branchA,ids.shiftA],ids.users.cashier);
  const refundSale=await write(`SELECT public.process_sale_split_idempotent(p_client_operation_key := $7,p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
    p_subtotal := 60,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 60,p_payments := $4::jsonb,p_status := 'completed',p_items := $5::jsonb,p_shift_id := $6,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,[refundSaleNumber.number,ids.branchA,ids.whA,JSON.stringify([{payment_method:'cash',amount:15},{payment_method:'card',amount:45}]),JSON.stringify([{product_id:product,unit_name:'piece',quantity:3,unit_price:20,discount_amount:0,bonus_quantity:0,total:60}]),ids.shiftA,'sale:'+randomUUID()],ids.users.cashier);
  expect(refundSale,JSON.stringify(refundSale)).toMatchObject({success:true,sale_id:expect.any(String)});
  const refundLine=(await db.query('SELECT id FROM public.sale_items WHERE sale_id=$1',[refundSale.sale_id])).rows[0].id;
  for(const index of [1,2]){
   if(mode==='committed')await restart();
   const items=[{sale_item_id:refundLine,quantity:1}],reason='QA recorded partial '+index;
   const request=await write('SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) r',['refund','sale',refundSale.sale_id,JSON.stringify({items,reason,refund_total:20,invoice_number:refundSaleNumber.number}),reason],ids.users.cashier);
   expect(request).toMatchObject({success:true,request_id:expect.any(String)});
   expect(await write('SELECT public.decide_manager_approval($1,true,$2) r',[request.request_id,'QA approved partial'],ids.users.super_admin)).toMatchObject({success:true});
   const refunded=await write('SELECT public.process_refund($1,$2::jsonb,$3) r',[refundSale.sale_id,JSON.stringify(items),reason],ids.users.cashier);
   expect(refunded,JSON.stringify(refunded)).toMatchObject({success:true,refunded_amount:20,fully_refunded:false});
  }
  if(mode==='committed'){await restart();await db.query("INSERT INTO public.shifts(branch_id,cashier_id,opened_at,created_at,status,opening_amount) VALUES($1,$2,($3::date::timestamp AT TIME ZONE 'Africa/Cairo')-interval '1 hour',($3::date::timestamp AT TIME ZONE 'Africa/Cairo')-interval '1 hour','open',0)",[ids.branchA,ids.users.owner,opening]);}

  const singleRefundNumber=await write('SELECT public.next_fiscal_pos_sale_number($1,$2,NULL) r',[ids.branchA,ids.shiftA],ids.users.cashier);
  const singleRefundSale=await write(`SELECT public.process_sale_split_idempotent(p_client_operation_key := $7,p_invoice_number := $1,p_branch_id := $2,p_warehouse_id := $3,p_customer_id := NULL,p_salesperson_id := NULL,
    p_subtotal := 40,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 40,p_payments := $4::jsonb,p_status := 'completed',p_items := $5::jsonb,p_shift_id := $6,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,[singleRefundNumber.number,ids.branchA,ids.whA,JSON.stringify([{payment_method:'cash',amount:10},{payment_method:'card',amount:30}]),JSON.stringify([{product_id:product,unit_name:'piece',quantity:2,unit_price:20,discount_amount:0,bonus_quantity:0,total:40}]),ids.shiftA,'sale:'+randomUUID()],ids.users.cashier);
  expect(singleRefundSale,JSON.stringify(singleRefundSale)).toMatchObject({success:true,sale_id:expect.any(String)});
  const singleRefundLine=(await db.query('SELECT id FROM public.sale_items WHERE sale_id=$1',[singleRefundSale.sale_id])).rows[0].id;
  const singleItems=[{sale_item_id:singleRefundLine,quantity:1}],singleReason='QA one unambiguous original refund';
  const singleRequest=await write('SELECT public.request_manager_approval($1,$2,$3,$4::jsonb,$5) r',['refund','sale',singleRefundSale.sale_id,JSON.stringify({items:singleItems,reason:singleReason,refund_total:20,invoice_number:singleRefundNumber.number}),singleReason],ids.users.cashier);
  expect(singleRequest).toMatchObject({success:true});expect(await write('SELECT public.decide_manager_approval($1,true,$2) r',[singleRequest.request_id,'QA approved single partial'],ids.users.super_admin)).toMatchObject({success:true});
  expect(await write('SELECT public.process_refund($1,$2::jsonb,$3) r',[singleRefundSale.sale_id,JSON.stringify(singleItems),singleReason],ids.users.cashier)).toMatchObject({success:true,refunded_amount:20,fully_refunded:false});
  const purchased=randomUUID(),supplier=randomUUID();
  const oldAt=(await db.query("SELECT ($1::date+time '12:00') AT TIME ZONE 'Africa/Cairo' at",[end])).rows[0].at;
  await db.query("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active,created_at,product_type) VALUES($1,'QA recorded purchase product',$2,7,15,true,$3,'ready')",[purchased,ids.branchA,oldAt]);
  await db.query("INSERT INTO public.suppliers(id,name,branch_id) VALUES($1,'QA independently recorded supplier',$2)",[supplier,ids.branchA]);
  await db.query('INSERT INTO public.inventory(product_id,warehouse_id,branch_id,quantity) VALUES($1,$2,$3,5)',[purchased,ids.whA,ids.branchA]);
  await db.query("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,created_at) VALUES($1,$2,$3,'QA OWN LOT',5,7,$4)",[purchased,ids.whA,ids.branchA,oldAt]);
  await db.query("INSERT INTO public.inventory_ledger(product_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,created_at) VALUES($1,$2,$3,5,7,35,0,5,'adjustment','opening',$4)",[purchased,ids.branchA,ids.whA,oldAt]);
  await db.query("INSERT INTO public.product_units(product_id,unit_name,conversion_factor,sale_price,cost_price,is_base) SELECT $1,'piece',1,15,7,true WHERE NOT EXISTS(SELECT 1 FROM public.product_units WHERE product_id=$1 AND is_base)",[purchased]);
  const baseUnit=(await db.query('SELECT unit_name FROM public.product_units WHERE product_id=$1 AND is_base',[purchased])).rows[0].unit_name;
  const actualPurchase=await write("SELECT public.process_purchase($1,$2,$3,$4,14,0,0,14,0,'credit','completed',NULL,$5::jsonb) r",['QA OWNER PURCHASE '+randomUUID(),supplier,ids.branchA,ids.whA,JSON.stringify([{product_id:purchased,unit_name:baseUnit,quantity:2,unit_cost:7}])],ids.users.super_admin);
  expect(actualPurchase,JSON.stringify(actualPurchase)).toMatchObject({success:true,purchase_id:expect.any(String)});
  const actualCashPurchase=await write("SELECT public.process_purchase($1,$2,$3,$4,7,0,0,7,7,'cash','completed',NULL,$5::jsonb) r",['QA OWNER CASH '+randomUUID(),supplier,ids.branchA,ids.whA,JSON.stringify([{product_id:purchased,unit_name:baseUnit,quantity:1,unit_cost:7}])],ids.users.super_admin);
  expect(actualCashPurchase,JSON.stringify(actualCashPurchase)).toMatchObject({success:true,purchase_id:expect.any(String)});
  const taxPurchase=await write("SELECT public.process_purchase($1,$2,$3,$4,7,0,1,8,0,'credit','completed',NULL,$5::jsonb) r",['QA OWNER TAX '+randomUUID(),supplier,ids.branchA,ids.whA,JSON.stringify([{product_id:purchased,unit_name:baseUnit,quantity:1,unit_cost:7}])],ids.users.super_admin);
  expect(taxPurchase,JSON.stringify(taxPurchase)).toMatchObject({success:true,purchase_id:expect.any(String)});
  const discountPurchase=await write("SELECT public.process_purchase($1,$2,$3,$4,7,2,1,6,0,'credit','completed',NULL,$5::jsonb) r",['QA OWNER TAX DISCOUNT '+randomUUID(),supplier,ids.branchA,ids.whA,JSON.stringify([{product_id:purchased,unit_name:baseUnit,quantity:1,unit_cost:7}])],ids.users.super_admin);
  expect(discountPurchase,JSON.stringify(discountPurchase)).toMatchObject({success:true,purchase_id:expect.any(String)});
  const rawId=randomUUID(),rawUnit=randomUUID();
  await db.query("INSERT INTO public.units(id,code,name,symbol,is_active) VALUES($1,$2,'QA mass unit','qa-kg',true)",[rawUnit,randomUUID()]);
  await db.query("INSERT INTO public.raw_materials(id,code,name,branch_id,unit_id,default_cost,is_active,created_at) VALUES($1,$2,'QA recorded raw purchase',$3,$4,5,true,$5)",[rawId,randomUUID(),ids.branchA,rawUnit,oldAt]);
  await db.query("INSERT INTO public.raw_material_inventory(raw_material_id,branch_id,quantity,avg_cost) VALUES($1,$2,5,5)",[rawId,ids.branchA]);
  await db.query("INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type,created_at) VALUES($1,$2,$3,'QA RAW OLD',5,5,'opening',$4)",[rawId,ids.branchA,ids.whA,oldAt]);
  await db.query("INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,created_at) VALUES($1,$2,$3,5,5,25,0,5,'adjustment','opening',$4)",[rawId,ids.branchA,ids.whA,oldAt]);
  await db.query("INSERT INTO private.raw_cost_v2_activated_coordinates(branch_id,activation_note,activated_at) VALUES($1,'QA existing approved raw branch',$2) ON CONFLICT DO NOTHING",[ids.branchA,oldAt]);
  const rawPurchase=await write("SELECT public.process_purchase($1,$2,$3,$4,12,0,0,12,0,'credit','completed',NULL,$5::jsonb) r",['QA OWNER RAW '+randomUUID(),supplier,ids.branchA,ids.whA,JSON.stringify([{raw_material_id:rawId,unit_name:'qa-kg',quantity:2,unit_cost:6}])],ids.users.super_admin);
  expect(rawPurchase,JSON.stringify(rawPurchase)).toMatchObject({success:true,purchase_id:expect.any(String)});
  const mixedPurchase=await write("SELECT public.process_purchase($1,$2,$3,$4,13,0,0,13,0,'credit','completed',NULL,$5::jsonb) r",['QA OWNER MIXED '+randomUUID(),supplier,ids.branchA,ids.whA,JSON.stringify([{raw_material_id:rawId,unit_name:'qa-kg',quantity:1,unit_cost:6},{product_id:purchased,unit_name:baseUnit,quantity:1,unit_cost:7}])],ids.users.super_admin);
  expect(mixedPurchase,JSON.stringify(mixedPurchase)).toMatchObject({success:true,purchase_id:expect.any(String)});
  const po=await write("SELECT public.create_purchase_order($1,$2,$3,'credit','QA receipt chain',$4::jsonb,NULL) r",[ids.branchA,supplier,ids.whA,JSON.stringify([{product_id:purchased,unit_name:baseUnit,quantity:3,unit_cost:7}])],ids.users.super_admin);
  expect(po).toMatchObject({success:true,purchase_id:expect.any(String)});
  for(const state of ['submitted','approved'])expect(await write('SELECT public.update_purchase_order_status($1,$2) r',[po.purchase_id,state],ids.users.super_admin)).toMatchObject({success:true});
  const poItem=(await db.query('SELECT id FROM public.purchase_items WHERE purchase_id=$1',[po.purchase_id])).rows[0].id;
  const grn1=await write('SELECT public.receive_purchase_order($1,$2::jsonb) r',[po.purchase_id,JSON.stringify([{purchase_item_id:poItem,quantity_received:1}])],ids.users.super_admin);
  expect(grn1,JSON.stringify(grn1)).toMatchObject({success:true,fully_received:false,receipt_id:expect.any(String)});
  const grn2=await write('SELECT public.receive_purchase_order($1,$2::jsonb) r',[po.purchase_id,JSON.stringify([{purchase_item_id:poItem,quantity_received:2}])],ids.users.super_admin);
  expect(grn2,JSON.stringify(grn2)).toMatchObject({success:true,fully_received:true,receipt_id:expect.any(String)});
  const pendingPo=await write("SELECT public.create_purchase_order($1,$2,$3,'credit','QA remain partial',$4::jsonb,NULL) r",[ids.branchA,supplier,ids.whA,JSON.stringify([{product_id:purchased,unit_name:baseUnit,quantity:2,unit_cost:7}])],ids.users.super_admin);
  expect(pendingPo).toMatchObject({success:true,purchase_id:expect.any(String)});
  for(const state of ['submitted','approved'])expect(await write('SELECT public.update_purchase_order_status($1,$2) r',[pendingPo.purchase_id,state],ids.users.super_admin)).toMatchObject({success:true});
  const pendingItem=(await db.query('SELECT id FROM public.purchase_items WHERE purchase_id=$1',[pendingPo.purchase_id])).rows[0].id;
  const pendingGrn=await write('SELECT public.receive_purchase_order($1,$2::jsonb) r',[pendingPo.purchase_id,JSON.stringify([{purchase_item_id:pendingItem,quantity_received:1}])],ids.users.super_admin);
  expect(pendingGrn,JSON.stringify(pendingGrn)).toMatchObject({success:true,fully_received:false,receipt_id:expect.any(String)});
  const secondWarehouse=randomUUID();await db.query("INSERT INTO public.warehouses(id,name,branch_id,is_active) VALUES($1,'QA other same branch warehouse',$2,true)",[secondWarehouse,ids.branchA]);
  await db.query('INSERT INTO public.inventory(product_id,warehouse_id,branch_id,quantity) VALUES($1,$2,$3,2)',[purchased,secondWarehouse,ids.branchA]);
  await db.query("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,created_at) VALUES($1,$2,$3,'QA already present destination',2,7,$4)",[purchased,secondWarehouse,ids.branchA,oldAt]);
  await db.query("INSERT INTO public.inventory_ledger(product_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,created_at) VALUES($1,$2,$3,2,7,14,0,2,'adjustment','opening',$4)",[purchased,ids.branchA,secondWarehouse,oldAt]);
  const transfer=await write("SELECT public.create_warehouse_transfer($1,$2,$3,$4::jsonb,'QA recorded same branch transfer',NULL) r",[ids.whA,secondWarehouse,ids.branchA,JSON.stringify([{item_type:'product',item_id:purchased,destination_item_id:purchased,quantity:1,unit_cost:7}])],ids.users.super_admin);
  expect(transfer,JSON.stringify(transfer)).toMatchObject({success:true,transfer_id:expect.any(String)});
  expect(await write('SELECT public.approve_warehouse_transfer($1) r',[transfer.transfer_id],ids.users.super_admin)).toMatchObject({success:true});
  await db.query("INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type,created_at) VALUES($1,$2,$3,'QA RAW DEST OLD',2,5,'opening',$4)",[rawId,ids.branchA,secondWarehouse,oldAt]);
  await db.query("INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,created_at) VALUES($1,$2,$3,2,5,10,0,2,'adjustment','opening',$4)",[rawId,ids.branchA,secondWarehouse,oldAt]);
  await db.query('UPDATE public.raw_material_inventory SET quantity=quantity+2 WHERE raw_material_id=$1 AND branch_id=$2',[rawId,ids.branchA]);
  const rawTransfer=await write("SELECT public.create_warehouse_transfer($1,$2,$3,$4::jsonb,'QA raw same branch transfer',NULL) r",[ids.whA,secondWarehouse,ids.branchA,JSON.stringify([{item_type:'raw_material',item_id:rawId,destination_item_id:rawId,quantity:1,unit_cost:5}])],ids.users.super_admin);
  expect(rawTransfer,JSON.stringify(rawTransfer)).toMatchObject({success:true,transfer_id:expect.any(String)});
  expect(await write('SELECT public.approve_warehouse_transfer($1) r',[rawTransfer.transfer_id],ids.users.super_admin)).toMatchObject({success:true});
  const productBalance=Number((await db.query('SELECT quantity FROM public.inventory WHERE product_id=$1 AND warehouse_id=$2 AND branch_id=$3',[purchased,ids.whA,ids.branchA])).rows[0].quantity);
  const rawBalance=Number((await db.query('SELECT quantity FROM public.raw_material_warehouse_inventory WHERE raw_material_id=$1 AND warehouse_id=$2 AND branch_id=$3',[rawId,ids.whA,ids.branchA])).rows[0].quantity);
  const nativeCount=async(item:Record<string,unknown>)=>{
   const count=await write("SELECT public.create_stock_count($1,$2,'cycle','QA recorded original count',$3::jsonb) r",[ids.branchA,ids.whA,JSON.stringify([item])],ids.users.super_admin);
   expect(count,JSON.stringify(count)).toMatchObject({success:true,stock_count_id:expect.any(String)});
   for(const fn of ['submit_stock_count','approve_stock_count','apply_stock_count'])expect(await write(`SELECT public.${fn}($1) r`,[count.stock_count_id],ids.users.super_admin)).toMatchObject({success:true});return count.stock_count_id;
  };
  const productCount=await nativeCount({product_id:purchased,counted_quantity:productBalance+1,reason:'QA recorded surplus'});
  const approvedPrice=await write('SELECT public.set_raw_material_price($1,$2,6,$3) r',[rawId,ids.branchA,'QA explicit latest approved price'],ids.users.super_admin);expect(approvedPrice).toMatchObject({success:true,event_id:expect.any(String)});
  const rawCount=await nativeCount({raw_material_id:rawId,counted_quantity:rawBalance-1,reason:'QA recorded raw shortage'});
  const wasteCategory=randomUUID();await db.query("INSERT INTO public.waste_categories(id,name,name_en,is_active) VALUES($1,'QA observed waste','QA observed waste',true)",[wasteCategory]);
  const wasteId=await write("SELECT public.create_waste_entry($1,$2,'damaged',1,99,NULL,NULL,NULL,$3,$4,NULL) r",[ids.branchA,wasteCategory,purchased,ids.whA],ids.users.super_admin);
  expect(typeof wasteId).toBe('string');
  expect((await runAsPersist(db,ids.users.super_admin,'SELECT public.approve_waste($1,true,NULL)',[wasteId])).error).toBeUndefined();
  const bankFunding=await write("SELECT public.process_treasury_deposit($1,$2,5,'QA observed bank funding') r",[ids.branchA,ids.treasuryBankA],ids.users.super_admin);
  expect(bankFunding).toMatchObject({success:true,transaction_id:expect.any(String)});
  const bankJournal=(await db.query("SELECT id FROM public.journal_entries WHERE branch_id=$1 AND reference_id=$2 AND reference_type='treasury_deposit'",[ids.branchA,bankFunding.transaction_id])).rows[0].id;
  const bankBook=Number((await db.query("SELECT COALESCE(sum(l.debit-l.credit),0) n FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.branch_id=$1 AND l.account_id=$2 AND j.entry_date<=CURRENT_DATE",[ids.branchA,ids.coaBankA])).rows[0].n);
  const bankR=await write("SELECT public.create_bank_reconciliation($1,$2,CURRENT_DATE,$3) r",[ids.branchA,ids.treasuryBankA,bankBook+5],ids.users.super_admin);
  expect(bankR).toMatchObject({success:true,reconciliation_id:expect.any(String)});
  const bankL=await write("SELECT public.add_statement_line($1,CURRENT_DATE,'QA matched statement',5,NULL) r",[bankR.reconciliation_id],ids.users.super_admin);
  expect(bankL).toMatchObject({success:true,line_id:expect.any(String)});
  expect(await write("SELECT public.match_bank_line($1,$2) r",[bankL.line_id,bankJournal],ids.users.super_admin)).toMatchObject({success:true});
  expect(await write("SELECT public.complete_bank_reconciliation($1) r",[bankR.reconciliation_id],ids.users.super_admin)).toMatchObject({success:true});
  const unmatchedR=await write("SELECT public.create_bank_reconciliation($1,$2,CURRENT_DATE,$3) r",[ids.branchA,ids.treasuryBankA,bankBook+2],ids.users.super_admin);
  expect(unmatchedR).toMatchObject({success:true,reconciliation_id:expect.any(String)});
  expect(await write("SELECT public.add_statement_line($1,CURRENT_DATE,'QA unmatched statement',2,NULL) r",[unmatchedR.reconciliation_id],ids.users.super_admin)).toMatchObject({success:true});
  expect(await write("SELECT public.complete_bank_reconciliation($1) r",[unmatchedR.reconciliation_id],ids.users.super_admin)).toMatchObject({success:true});
  const offlineNumber=await write('SELECT public.next_fiscal_pos_sale_number($1,$2,NULL) r',[ids.branchA,ids.shiftA],ids.users.cashier);
  const offlineKey='sale:'+randomUUID();
  const normalReceipt=await write(`SELECT public.process_offline_sale_idempotent(p_client_operation_key := $1,p_invoice_number := $2,p_branch_id := $3,p_warehouse_id := $4,p_customer_id := NULL,p_salesperson_id := NULL,p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,p_paid_amount := 20,p_payment_method := 'cash',p_status := 'completed',p_items := $5::jsonb,p_shift_id := $6,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL,p_reconcile_only := false) r`,[offlineKey,offlineNumber.number,ids.branchA,ids.whA,JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]),ids.shiftA],ids.users.cashier);
  expect(normalReceipt,JSON.stringify(normalReceipt)).toMatchObject({success:true,sale_id:expect.any(String)});
  const opKey=(await db.query('SELECT operation_key FROM private.pos_sale_idempotency WHERE sale_id=$1',[normalReceipt.sale_id])).rows[0].operation_key;

  const lotProduct=randomUUID(),lotUnit=randomUUID();
  await db.query("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,'QA original multi-lot product',$2,8,20,true)",[lotProduct,ids.branchA]);
  await db.query("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,'QA multi-lot unit','ready',$3,8,20,true)",[lotUnit,randomUUID(),ids.branchA]);
  await db.query('INSERT INTO public.product_unit_links(product_id,unit_id,quantity) VALUES($1,$2,1)',[lotProduct,lotUnit]);
  await db.query('INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost) VALUES($1,$2,$3,1,7),($1,$2,$3,1,9)',[lotUnit,ids.branchA,ids.whA]);
  await attachRawComponentToUnit(db,lotUnit,ids.branchA,ids.whA,4,8);
  const lotNumber=await write('SELECT public.next_fiscal_pos_sale_number($1,$2,NULL) r',[ids.branchA,ids.shiftA],ids.users.cashier);
  const lotSale=await write(`SELECT public.process_sale_idempotent(p_client_operation_key := $1,p_invoice_number := $2,p_branch_id := $3,p_warehouse_id := $4,p_customer_id := NULL,p_salesperson_id := NULL,p_subtotal := 40,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 40,p_paid_amount := 40,p_payment_method := 'cash',p_status := 'completed',p_items := $5::jsonb,p_shift_id := $6,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,['sale:'+randomUUID(),lotNumber.number,ids.branchA,ids.whA,JSON.stringify([{product_id:lotProduct,unit_name:'piece',quantity:2,unit_price:20,discount_amount:0,bonus_quantity:0,total:40}]),ids.shiftA],ids.users.cashier);
  expect(lotSale,JSON.stringify(lotSale)).toMatchObject({success:true,sale_id:expect.any(String)});
  let creditSaleId='',creditReceiptId='',partyPurchaseId='',partySupplierReceiptId='',creditEmployee='',creditSupplier='';
  if(mode==='transaction'){
   creditEmployee=(await db.query("INSERT INTO public.customers(name,branch_id,customer_type) VALUES('QA actual new employee credit',$1,'employee') RETURNING id",[ids.branchA])).rows[0].id;
   creditSupplier=(await db.query("INSERT INTO public.suppliers(name,branch_id) VALUES('QA actual new supplier settlement',$1) RETURNING id",[ids.branchA])).rows[0].id;
   const creditNumber=await write('SELECT public.next_fiscal_pos_sale_number($1,$2,NULL) r',[ids.branchA,ids.shiftA],ids.users.cashier);
   const creditSale=await write(`SELECT public.process_sale_idempotent(p_client_operation_key := $1,p_invoice_number := $2,p_branch_id := $3,p_warehouse_id := $4,p_customer_id := $5,p_salesperson_id := NULL,p_subtotal := 20,p_discount_amount := 0,p_discount_type := 'amount',p_tax_amount := 0,p_bonus_amount := 0,p_total := 20,p_paid_amount := 0,p_payment_method := 'credit',p_status := 'completed',p_items := $6::jsonb,p_shift_id := $7,p_order_type := 'takeaway',p_table_id := NULL,p_order_id := NULL,p_guest_count := NULL) r`,['sale:'+randomUUID(),creditNumber.number,ids.branchA,ids.whA,creditEmployee,JSON.stringify([{product_id:product,unit_name:'piece',quantity:1,unit_price:20,discount_amount:0,bonus_quantity:0,total:20}]),ids.shiftA],ids.users.cashier);
   expect(creditSale,JSON.stringify(creditSale)).toMatchObject({success:true,sale_id:expect.any(String)});creditSaleId=String(creditSale.sale_id);
   const collected=await write("SELECT public.receive_payment($1,$2,5,'cash',$3,'QA actual employee collection') r",[creditEmployee,ids.branchA,creditSaleId],ids.users.super_admin);expect(collected,JSON.stringify(collected)).toMatchObject({success:true,payment_id:expect.any(String)});creditReceiptId=String(collected.payment_id);
   const credited=await write("SELECT public.process_purchase($1,$2,$3,$4,7,0,0,7,0,'credit','completed',NULL,$5::jsonb) r",['QA actual party purchase '+randomUUID(),creditSupplier,ids.branchA,ids.whA,JSON.stringify([{product_id:purchased,unit_name:baseUnit,quantity:1,unit_cost:7}])],ids.users.super_admin);
   expect(credited,JSON.stringify(credited)).toMatchObject({success:true,purchase_id:expect.any(String)});partyPurchaseId=String(credited.purchase_id);
   const settled=await write("SELECT public.pay_supplier_from_treasury($1,$2,3,$3,$4,'QA actual supplier settlement') r",[creditSupplier,ids.branchA,cashId,partyPurchaseId],ids.users.super_admin);expect(settled,JSON.stringify(settled)).toMatchObject({success:true,payment_id:expect.any(String)});partySupplierReceiptId=String(settled.payment_id);
  }
  const original=(await db.query("SELECT md5(to_jsonb(t)::text) digest FROM public.treasury_accounts t WHERE id=$1",[cashId])).rows;
  const old=(await db.query("SELECT id,md5(to_jsonb(d)::text) digest FROM public.daily_closes d WHERE branch_id=$1",[ids.branchA])).rows;
  const scope=await read('SELECT public.get_owner_period_opening_candidates($1,$2,$3) r',[ids.branchA,start,end]);
  expect(scope,JSON.stringify(scope)).toMatchObject({success:true,opening_date:opening});
  const cash=(scope.rows as Array<{key:string;account_label:string;account_type:string;account_scope:string}>).find(x=>x.account_label===cashName&&x.account_type==='cash'&&x.account_scope==='branch')!;
  expect(cash).toBeTruthy();
  const choices={[cash.key]:{mode:'document_candidate',amount:18.45,document_date:opening,reference:'QA counted cash'}};
  const candidate=await write('SELECT public.save_owner_period_opening_candidates($1,$2,$3,$4,$5,$6::jsonb) r',[ids.branchA,start,end,scope.scope_digest,randomUUID(),JSON.stringify(choices)]);
  expect(candidate,JSON.stringify(candidate)).toMatchObject({success:true,count:1,proposal_only:true,period_sealed:false});
  const cardScope=await read('SELECT public.get_owner_period_card_settlement_candidates($1,$2,$3) r',[ids.branchA,start,end]);
  expect(cardScope,JSON.stringify(cardScope)).toMatchObject({success:true,opening_date:opening,proposal_only:true});
  const cardKey=(cardScope.branches as Array<{key:string;branch_id:string}>).find(x=>x.branch_id===ids.branchA)!.key;
  const cardChoices={[cardKey]:{mode:'documented_none',all_providers:true,document_date:opening,reference:'QA provider none verified'}};
  const card=await write('SELECT public.save_owner_period_card_settlement_candidates($1,$2,$3,$4,$5,$6,$7::jsonb) r',[ids.branchA,start,end,cardScope.scope_digest,randomUUID(),'branches',JSON.stringify(cardChoices)]);
  expect(card,JSON.stringify(card)).toMatchObject({success:true,scope_complete:true,period_sealed:false});
  const archive=await write('SELECT public.prepare_fiscal_late_observed_archive($1,$2,$3,$4) r',[ids.branchA,start,end,randomUUID()]);
  expect(archive,JSON.stringify(archive)).toMatchObject({success:true,period_start:start,through_date:end,receipt_created:false});
  const base=[ids.branchA,archive.archive_reference,archive.source_digest];
  const review=await write('SELECT public.capture_fiscal_late_coordinate_review($1,$2,$3,$4) r',[...base,randomUUID()]);
  expect(review,JSON.stringify(review)).toMatchObject({success:true,available:true,ready:false});
  const args=[...base,review.review_reference,review.manifest_digest],previewSql='SELECT public.get_fiscal_owner_saved_opening_import_preview($1,$2,$3,$4,$5) r',importSql='SELECT public.import_fiscal_owner_saved_opening_candidates($1,$2,$3,$4,$5,$6,$7) r';
  expect(await read(previewSql,args,ids.users.cashier_b)).toMatchObject({success:false,error:'FISCAL_SAVED_CANDIDATE_ACCESS_REQUIRED'});
  const preview=await read(previewSql,args);
  expect(preview,JSON.stringify(preview)).toMatchObject({success:true,candidate_reference:candidate.reference,opening_date:opening,count:1,ready:false,opening_applied:false,receipt_created:false});
  expect(await write(importSql,[...args,candidate.reference,randomUUID()],ids.users.cashier_b)).toMatchObject({success:false,error:'FISCAL_SAVED_CANDIDATE_ACCESS_REQUIRED'});
  const wrong=await write(importSql,[...args,randomUUID(),randomUUID()]);expect(wrong.success).toBe(false);
  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_late_coordinate_proposal WHERE review_id=$1",[review.review_reference])).rows[0].n).toBe(0);
  const request=randomUUID(),result=await write(importSql,[...args,candidate.reference,request]);
  expect(result,JSON.stringify(result)).toMatchObject({success:true,candidate_reference:candidate.reference,review_reference:review.review_reference,imported_count:1,replay:false,owner_documents_verified:false,historically_certified:false,opening_applied:false,receipt_created:false,ready:false});
  expect(await write(importSql,[...args,candidate.reference,request])).toMatchObject({success:true,import_reference:result.import_reference,replay:true});
  expect(await write(importSql,[...args,candidate.reference,randomUUID()])).toMatchObject({success:false,error:'FISCAL_SAVED_CANDIDATE_EXISTING_REVIEW'});
  const submission=(await db.query("SELECT entries FROM private.fiscal_owner_holdings_evidence_submission WHERE scope_id=$1 AND submission_digest=$2",[result.scope_reference,result.submission_digest])).rows[0].entries;
  expect(Object.values(submission)).toEqual([expect.objectContaining({mode:'document_candidate',document_date:opening,document_amount:'18.45',document_currency:'EGP',reference:'QA counted cash',verified:false})]);
  const barrierScope=[ids.branchA,result.scope_reference,result.scope_digest];
  const prepareBarrier='SELECT public.prepare_fiscal_owner_offline_barrier($1,$2,$3,$4) r',registerDevice='SELECT public.register_fiscal_offline_device($1,$2,$3) r',barrierStatus='SELECT public.get_fiscal_owner_offline_barrier_status($1,$2,$3,$4) r',ackDrain='SELECT public.ack_fiscal_offline_drain($1,$2,$3,$4,$5,$6,$7) r';
  const emptyBarrier=await write(prepareBarrier,[...barrierScope,randomUUID()]);
  expect(emptyBarrier).toMatchObject({success:true,registered_device_count:0,legacy_unknown_clients:true,offline_lease_enforced:false,ready:false});
  const deviceKey=randomUUID(),cashier=ids.users.cashier;
  expect(await write(registerDevice,[ids.branchB,deviceKey,'qa-test'],cashier)).toMatchObject({success:false,error:'FISCAL_OFFLINE_DEVICE_SCOPE_REQUIRED'});
  const enrolled=await write(registerDevice,[ids.branchA,deviceKey,'qa-test'],cashier);expect(enrolled).toMatchObject({success:true,device_reference:expect.any(String),registered_only:true,ready:false});
  expect(await write(registerDevice,[ids.branchA,deviceKey,'qa-test'],cashier)).toMatchObject({success:true,device_reference:enrolled.device_reference});
  expect(await write(barrierStatus,[...barrierScope,emptyBarrier.barrier_reference])).toMatchObject({success:true,roster_changed:true,registered_device_count:0,current_registered_device_count:1,ready:false});
  expect(await write(prepareBarrier,[...barrierScope,randomUUID()],cashier)).toMatchObject({success:false,error:'FISCAL_OFFLINE_OWNER_SCOPE_REQUIRED'});
  const barrierReq=randomUUID(),barrier=await write(prepareBarrier,[...barrierScope,barrierReq]);
  expect(barrier).toMatchObject({success:true,registered_device_count:1,ready:false});
  const ackBase=[ids.branchA,enrolled.device_reference,deviceKey,barrier.barrier_reference];
  const listDevice='SELECT public.get_fiscal_offline_device_barriers($1,$2,$3) r';
  expect(await write(listDevice,[ids.branchA,enrolled.device_reference,deviceKey],cashier)).toMatchObject({success:true,rows:[{barrier_reference:barrier.barrier_reference,period_start:start,through_date:end,roster_changed:false}],ready:false});
  expect(await write(listDevice,[ids.branchA,enrolled.device_reference,deviceKey],ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_OFFLINE_DEVICE_SCOPE_REQUIRED'});


  expect(await write(ackDrain,[...ackBase,randomUUID(),[0,0,0,0,0],[opKey]],ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_OFFLINE_DEVICE_SCOPE_REQUIRED'});
  expect(await write(ackDrain,[...ackBase,randomUUID(),[1,0,0,0,0],[opKey]],cashier)).toMatchObject({success:true,unresolved_count:1,verified_receipt_count:1,local_candidate_clear:false,whole_branch_verified:false,ready:false});
  expect(await write(ackDrain,[...ackBase,randomUUID(),[0,0,0,0,0],['sale:'+randomUUID()]],cashier)).toMatchObject({success:true,verified_receipt_count:0,local_candidate_clear:false,ready:false});
  const ackReq=randomUUID(),ack=await write(ackDrain,[...ackBase,ackReq,[0,0,0,0,0],[opKey]],cashier);
  expect(ack).toMatchObject({success:true,verified_receipt_count:1,local_candidate_clear:true,local_queues_frozen:false,whole_branch_verified:false,ready:false});
  expect(await write(ackDrain,[...ackBase,ackReq,[0,0,0,0,0],[opKey]],cashier)).toMatchObject({success:true,ack_reference:ack.ack_reference});
  expect(await write(ackDrain,[...ackBase,ackReq,[1,0,0,0,0],[opKey]],cashier)).toMatchObject({success:false,error:'FISCAL_OFFLINE_ACK_CONFLICT'});
  const drainStatus=await write(barrierStatus,[...barrierScope,barrier.barrier_reference]);
  expect(drainStatus).toMatchObject({success:true,acknowledged_device_count:1,local_clear_candidate_count:1,pending_device_count:0,legacy_unknown_clients:true,whole_branch_verified:false,ready:false});
  expect(JSON.stringify(drainStatus)).not.toContain(opKey);expect(JSON.stringify(drainStatus)).not.toContain(deviceKey);
  expect(await write(barrierStatus,[...barrierScope,barrier.barrier_reference],cashier)).toMatchObject({success:false,error:'FISCAL_OFFLINE_OWNER_SCOPE_REQUIRED'});
  expect(await write(registerDevice,[ids.branchA,randomUUID(),'qa-test'],cashier)).toMatchObject({success:true});
  expect(await write(ackDrain,[...ackBase,randomUUID(),[0,0,0,0,0],[opKey]],cashier)).toMatchObject({success:false,error:'FISCAL_OFFLINE_BARRIER_UNKNOWN_OR_STALE'});
  expect(await write(prepareBarrier,[...barrierScope,barrierReq])).toMatchObject({success:false,error:'FISCAL_OFFLINE_ROSTER_CHANGED'});
  expect(await write(barrierStatus,[...barrierScope,barrier.barrier_reference])).toMatchObject({success:true,roster_changed:true,current_registered_device_count:2,ready:false});
  expect(await write(listDevice,[ids.branchA,enrolled.device_reference,deviceKey],cashier)).toMatchObject({success:true,rows:[{barrier_reference:barrier.barrier_reference,roster_changed:true}],ready:false});
  expect((await db.query("SELECT has_table_privilege('authenticated','private.fiscal_offline_device_registry','SELECT') auth,has_table_privilege('anon','private.fiscal_offline_drain_ack','SELECT') anon,has_table_privilege('service_role','private.fiscal_offline_drain_barrier','SELECT') service")).rows[0]).toEqual({auth:false,anon:false,service:false});

  const programSql='SELECT public.prepare_fiscal_owner_program_balances($1,$2,$3,$4) r',programArgs=[ids.branchA,result.scope_reference,result.scope_digest,randomUUID()];
  expect(await write(programSql,programArgs,ids.users.cashier_b)).toMatchObject({success:false,error:'FISCAL_PROGRAM_OWNER_SCOPE_REQUIRED'});
  const program=await write(programSql,programArgs);
  expect(program,JSON.stringify(program)).toMatchObject({success:true,scope_reference:result.scope_reference,program_recorded_sources_prepared:true,ready:false,receipt_created:false,external_documents_required:['cash_count','bank_statement','card_provider_statements']});
  expect(await write(programSql,programArgs)).toMatchObject({success:true,bundle_reference:program.bundle_reference,replay:true});
  const page=await read('SELECT public.get_fiscal_owner_holdings_evidence_page($1,$2,$3,NULL,\'customer\',0,25) r',[ids.branchA,result.scope_reference,result.scope_digest]);
  expect(page.success).toBe(true);const keys=(page.rows as Array<{key:string}>).map(x=>x.key);expect(keys.length).toBeGreaterThan(0);
  const pageArgs=[ids.branchA,result.scope_reference,result.scope_digest,program.bundle_reference,program.bundle_digest,keys];
  const pg=await read('SELECT public.get_fiscal_owner_program_balance_page($1,$2,$3,$4,$5,$6) r',pageArgs);
  expect(pg,JSON.stringify(pg)).toMatchObject({success:true,bundle_reference:program.bundle_reference,recorded_candidate_only:true,ready:false});
  expect((pg.rows as unknown[]).length).toBe(keys.length);
  expect(await read('SELECT public.get_fiscal_owner_program_balance_page($1,$2,$3,$4,$5,$6) r',pageArgs,ids.users.cashier_b)).toMatchObject({success:false,error:'FISCAL_PROGRAM_OWNER_SCOPE_REQUIRED'});
  const stockPageSql='SELECT public.get_fiscal_owner_program_stock_page($1,$2,$3,$4,$5,$6,$7) r',stockPageArgs=[ids.branchA,result.scope_reference,result.scope_digest,program.bundle_reference,program.bundle_digest,0,25];
  const stockPage=await read(stockPageSql,stockPageArgs);
  expect(stockPage).toMatchObject({success:true,branch_id:ids.branchA,scope_reference:result.scope_reference,bundle_reference:program.bundle_reference,bundle_digest:program.bundle_digest,terminal_date:end,opening_date:opening,offset:0,limit:25,recorded_candidate_only:true,current_balance:false,historically_certified:false,ready:false});
  expect(Number(stockPage.total)).toBeGreaterThan(0);
  const stockRows=stockPage.rows as Array<{key:string;item_label:string|null;warehouse_label:string|null;terminal_quantity:number|null;terminal_recorded_value:number|null;usable:boolean}>;
  expect(stockRows.length).toBe(Math.min(Number(stockPage.total),25));expect(new Set(stockRows.map(x=>x.key)).size).toBe(stockRows.length);
  expect(stockRows.some(x=>typeof x.item_label==='string'&&typeof x.warehouse_label==='string')).toBe(true);
  expect(JSON.stringify(stockRows)).not.toContain('source_manifest');
  expect(await read(stockPageSql,stockPageArgs,ids.users.cashier_b)).toMatchObject({success:false,error:'FISCAL_PROGRAM_OWNER_SCOPE_REQUIRED'});
  expect(await read(stockPageSql,[...stockPageArgs.slice(0,4),'0'.repeat(32),0,25])).toMatchObject({success:false,error:'FISCAL_PROGRAM_PAGE_INVALID'});
  expect(await read(stockPageSql,[...stockPageArgs.slice(0,6),26])).toMatchObject({success:false,error:'FISCAL_PROGRAM_PAGE_INVALID'});

  const dry=await write('SELECT public.prepare_fiscal_owner_atomic_dry_run($1,$2,$3,$4) r',[ids.branchA,result.scope_reference,result.scope_digest,randomUUID()]);
  expect(dry,JSON.stringify(dry)).toMatchObject({success:true,owner_reporting_document_choices_bound:1,ready:false,opening_applied:false,receipt_created:false});
  const plan=await write('SELECT public.prepare_fiscal_owner_reporting_openings($1,$2,$3,$4) r',[ids.branchA,dry.dry_run_reference,dry.dry_run_digest,randomUUID()]);
  expect(plan,JSON.stringify(plan)).toMatchObject({success:true,line_count:1,rows:[expect.objectContaining({amount:18.45,currency:'EGP',source_mode:'owner_document_reporting_opening'})],ready:false,opening_applied:false,receipt_created:false});
  const finalArgs=[ids.branchA,plan.plan_reference,plan.line_manifest_digest],finalRead='SELECT public.get_fiscal_owner_final_review_preview($1,$2,$3) r',bind='SELECT public.bind_fiscal_owner_final_review($1,$2,$3,$4,$5,$6) r';
  const final=await write(finalRead,finalArgs);expect(final,JSON.stringify(final)).toMatchObject({success:true,program_bundle_reference:program.bundle_reference,card_candidate_reference:card.reference,card_proposal_complete:true,can_bind_review:true,ready:false,receipt_created:false,coverage_count:dry.coordinate_count});
  expect(Number(final.coverage_unresolved_count)).toBeGreaterThan(0);
  expect(final.recorded_source_status).toMatchObject({success:true,recorded_source_proof_complete_candidate:false,historical_physical_balances_verified:false,external_documents_assessed:false,writer_fence_proven:false,source_financial_complete:false,owner_confirmation_available:false,ready:false,source_readiness_digest:expect.stringMatching(/^[0-9a-f]{32}$/)});
  await db.query("SELECT set_config('app.user_id',$1,true)",[owner]);
  const sourceWithoutCard=(await db.query("SELECT private.fiscal_owner_whole_recorded_source_readiness(h,b,NULL) r FROM private.fiscal_owner_holdings_evidence_scope h JOIN private.fiscal_owner_program_balance_bundle b ON b.scope_id=h.id WHERE h.id=$1 AND b.id=$2",[result.scope_reference,program.bundle_reference])).rows[0].r;
  expect(sourceWithoutCard).toEqual(final.recorded_source_status);
  expect((await db.query("SELECT private.fiscal_owner_whole_recorded_source_readiness(h,b,'{\"rows\":[]}'::jsonb) r FROM private.fiscal_owner_holdings_evidence_scope h JOIN private.fiscal_owner_program_balance_bundle b ON b.scope_id=h.id WHERE h.id=$1 AND b.id=$2",[result.scope_reference,program.bundle_reference])).rows[0].r).toMatchObject({success:false,error:'FISCAL_SOURCE_READINESS_SCOPE_REQUIRED'});
  await db.query('RESET app.user_id');
  const counts=final.coverage_summary as Record<string,{covered:number;unresolved:number;total:number}>;
  expect(counts.treasury.covered).toBeGreaterThanOrEqual(1);expect(counts.open_work.unresolved).toBeGreaterThan(0);
  expect(await write(bind,[...finalArgs,final.preview_digest,randomUUID(),false])).toMatchObject({success:false,error:'FISCAL_FINAL_REVIEW_CONFIRMATION_REQUIRED'});
  expect(await write(bind,[...finalArgs,'f'.repeat(32),randomUUID(),true])).toMatchObject({success:false,error:'FISCAL_FINAL_REVIEW_EVIDENCE_CHANGED_OR_MISSING'});
  await db.query("SELECT set_config('app.user_id',$1,true)",[owner]);
  expect((await db.query('SELECT private.fiscal_late_owner_plan_final_gate($1,$2,$3) r',finalArgs)).rows[0].r).toMatchObject({success:false,error:'FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED',ready:false,receipt_created:false});
  await db.query('RESET app.user_id');
  const bindReq=randomUUID(),binding=await write(bind,[...finalArgs,final.preview_digest,bindReq,true]);
  expect(binding,JSON.stringify(binding)).toMatchObject({success:true,bound_card_candidate:card.reference,bound_program_bundle:program.bundle_reference,ready:false,receipt_created:false,review_bound_only:true,coverage_digest:final.coverage_digest,coverage_count:final.coverage_count,coverage_unresolved_count:final.coverage_unresolved_count});
  const reviewedOffline=final.offline_drain_status as {offline_drain_readiness_digest:string;blockers:string[]};
  expect(reviewedOffline).toMatchObject({success:true,registered_device_count:1,current_registered_device_count:2,acknowledged_device_count:1,local_clear_candidate_count:1,roster_changed:true,legacy_unknown_clients:true,offline_lease_enforced:false,local_queues_frozen:false,receipt_payload_verified:false,whole_branch_verified:false,ready:false});
  expect(reviewedOffline.blockers).toEqual(expect.arrayContaining(['LEGACY_CLIENT_COVERAGE_UNKNOWN','OFFLINE_LEASE_NOT_ENFORCED','LOCAL_QUEUES_NOT_FROZEN','OPERATION_PAYLOAD_RECEIPTS_NOT_PROVEN','DEVICE_ROSTER_CHANGED']));
  expect(binding).toMatchObject({offline_drain_readiness_digest:reviewedOffline.offline_drain_readiness_digest,offline_drain_complete_candidate:false});
  expect((await db.query('SELECT offline_drain_readiness_digest,offline_drain_complete_candidate FROM private.fiscal_owner_final_review_binding WHERE id=$1',[binding.binding_reference])).rows[0]).toEqual({offline_drain_readiness_digest:reviewedOffline.offline_drain_readiness_digest,offline_drain_complete_candidate:false});
  const reviewedSource=final.recorded_source_status as {source_readiness_digest:string;blockers:string[]};
  expect(binding).toMatchObject({recorded_source_readiness_digest:reviewedSource.source_readiness_digest,recorded_source_complete_candidate:false});
  expect((await db.query('SELECT recorded_source_readiness_digest,recorded_source_complete_candidate FROM private.fiscal_owner_final_review_binding WHERE id=$1',[binding.binding_reference])).rows[0]).toEqual({recorded_source_readiness_digest:reviewedSource.source_readiness_digest,recorded_source_complete_candidate:false});
  await db.query("SELECT set_config('app.user_id',$1,true)",[owner]);
  const sourceGate=(await db.query('SELECT private.fiscal_late_owner_plan_final_gate($1,$2,$3) r',finalArgs)).rows[0].r;
  expect(sourceGate).toMatchObject({success:false,error:'FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED',ready:false,receipt_created:false,source_readiness_digest:reviewedSource.source_readiness_digest,source_blockers:reviewedSource.blockers,offline_drain_readiness_digest:reviewedOffline.offline_drain_readiness_digest,offline_drain_blockers:reviewedOffline.blockers});
  if(mode==='committed'){
   const contender=openDb(testDatabaseUrl);await contender.connect();try{
    await contender.query("BEGIN; SET LOCAL lock_timeout='250ms'; SET LOCAL statement_timeout='3s'");
    const blocked=await runAsPersist(contender,cashier,registerDevice,[ids.branchA,randomUUID(),'qa-test']);expect(blocked.error).toMatch(/lock timeout/i);
    await contender.query('ROLLBACK');
    await contender.query("BEGIN; SET LOCAL lock_timeout='250ms'; SET LOCAL statement_timeout='3s'");
    const unrelated=await runAsPersist(contender,ids.users.super_admin,registerDevice,[ids.branchB,randomUUID(),'qa-test']);expect(unrelated.error).toBeUndefined();expect(unrelated.rows[0]?.r).toMatchObject({success:true,branch_id:ids.branchB,ready:false});
   }finally{await contender.query('ROLLBACK').catch(()=>{});await contender.end();}
  }

  expect((await db.query('SELECT private.fiscal_confirm_late_owner_reporting_plan($1,$2,$3,$4) r',[...finalArgs,randomUUID()])).rows[0].r).toMatchObject({success:false,error:'FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED',ready:false,receipt_created:false});
  await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.cashier]);
  expect((await db.query('SELECT private.fiscal_late_owner_plan_final_gate($1,$2,$3) r',finalArgs)).rows[0].r).toMatchObject({success:false,error:'FISCAL_FINAL_OWNER_PLAN_UNKNOWN'});
  await db.query('RESET app.user_id');
  await db.query('SAVEPOINT changed_device_roster_review');try{
   const refreshed=await write(prepareBarrier,[...barrierScope,randomUUID()]);expect(refreshed).toMatchObject({success:true,registered_device_count:2,ready:false});
   const superseding=await write(prepareBarrier,[...barrierScope,randomUUID()]);expect(superseding).toMatchObject({success:true,registered_device_count:2,ready:false});
   expect(await write(ackDrain,[ids.branchA,enrolled.device_reference,deviceKey,refreshed.barrier_reference,randomUUID(),[0,0,0,0,0],[opKey]],cashier)).toMatchObject({success:false,error:'FISCAL_OFFLINE_BARRIER_UNKNOWN_OR_STALE'});
   const newerPreview=await write(finalRead,finalArgs);expect(newerPreview.success).toBe(true);expect(newerPreview.preview_digest).not.toBe(final.preview_digest);expect(newerPreview.recorded_source_status).toEqual(final.recorded_source_status);
   expect(await write(bind,[...finalArgs,final.preview_digest,randomUUID(),true])).toMatchObject({success:false,error:'FISCAL_FINAL_REVIEW_EVIDENCE_CHANGED_OR_MISSING'});
   const reported=await write(ackDrain,[ids.branchA,enrolled.device_reference,deviceKey,superseding.barrier_reference,randomUUID(),[0,0,0,0,0],[opKey]],cashier);expect(reported).toMatchObject({success:true,receipt_payload_verified:false,whole_branch_verified:false,ready:false});
   const acknowledgedPreview=await write(finalRead,finalArgs);expect(acknowledgedPreview.preview_digest).not.toBe(newerPreview.preview_digest);
   expect(await write(listDevice,[ids.branchA,enrolled.device_reference,deviceKey],cashier)).toMatchObject({success:true,rows:[{barrier_reference:superseding.barrier_reference,roster_changed:false}],ready:false});
  }finally{await db.query('ROLLBACK TO SAVEPOINT changed_device_roster_review');await db.query('RELEASE SAVEPOINT changed_device_roster_review');}
  const restoredReview=await write(finalRead,finalArgs);expect(restoredReview.preview_digest).toBe(final.preview_digest);expect(restoredReview.offline_drain_status).toEqual(final.offline_drain_status);
  const matrix=(await db.query("SELECT coverage_manifest FROM private.fiscal_owner_final_review_binding WHERE id=$1",[binding.binding_reference])).rows[0].coverage_manifest as Array<{kind:string;covered:boolean;status:string}>;
  expect(matrix.length).toBe(final.coverage_count);
  expect(matrix.filter(x=>!x.covered).length).toBe(final.coverage_unresolved_count);
  expect(matrix).toEqual(expect.arrayContaining([expect.objectContaining({kind:'treasury',covered:true,status:'OWNER_EXTERNAL_DOCUMENT_BOUND'}),expect.objectContaining({kind:'open_work',covered:false,status:'OLD_PERIOD_OPEN_WORK_REQUIRES_RESOLUTION',proof:expect.objectContaining({success:true,historical_status_verified:false,offline_queue_verified:false,writer_fence_proven:false})})]));
  const openProof=(await db.query("SELECT x->'proof' proof FROM private.fiscal_owner_final_review_binding r CROSS JOIN LATERAL jsonb_array_elements(r.coverage_manifest)x WHERE r.id=$1 AND x->>'kind'='open_work'",[binding.binding_reference])).rows[0].proof;
  const expectedEvents=(await db.query("SELECT count(*)::int n FROM private.fiscal_late_existing_event e JOIN private.fiscal_owner_program_balance_bundle b ON b.observation_id=e.observation_id WHERE b.id=$1 AND e.branch_id=$2",[program.bundle_reference,ids.branchA])).rows[0].n;
  expect(openProof.event_coverage).toMatchObject({success:true,event_count:expectedEvents,financial_complete:false,event_coverage_digest:expect.stringMatching(/^[0-9a-f]{32}$/)});
  expect(openProof.event_coverage.event_count).toBe(openProof.event_coverage.recorded_effect_count+openProof.event_coverage.recorded_metadata_count+openProof.event_coverage.event_unresolved_count);
  expect(openProof.event_coverage.event_unresolved_count).toBeGreaterThan(0);
  expect(sourceWithoutCard).toMatchObject({event_count:expectedEvents,recorded_effect_count:openProof.event_coverage.recorded_effect_count,recorded_metadata_count:openProof.event_coverage.recorded_metadata_count,unresolved_event_count:openProof.event_coverage.event_unresolved_count,blockers:expect.arrayContaining(['ACTIVE_SOURCE_EFFECTS_UNRESOLVED'])});
  expect(openProof.event_coverage.recorded_effect_count).toBeGreaterThan(0);
  expect(openProof.event_coverage.recorded_metadata_count).toBeGreaterThan(0);
  expect(openProof.event_coverage.family_summary.raw_price_event.recorded_metadata_count).toBeGreaterThan(0);
  await db.query("SELECT set_config('app.user_id',$1,true)",[owner]);
  const priceProofSql="SELECT private.fiscal_late_explicit_price_metadata(b,e) proof FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='raw_price_event' AND e.source_id=$2";
  expect((await db.query(priceProofSql,[program.bundle_reference,approvedPrice.event_id])).rows[0].proof).toMatchObject({recorded_pricing_metadata_only:true,financial_posting_certified:false,physical_stock_certified:false});
  await db.query('SAVEPOINT altered_price_metadata');try{
   await db.query('UPDATE public.raw_material_price_events SET unit_cost=unit_cost+1 WHERE id=$1',[approvedPrice.event_id]);
   expect((await db.query(priceProofSql,[program.bundle_reference,approvedPrice.event_id])).rows[0].proof).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT altered_price_metadata');await db.query('RELEASE SAVEPOINT altered_price_metadata');}
  await db.query('SAVEPOINT altered_price_read_model');try{
   await db.query("UPDATE private.raw_approved_price_read_model SET unit_cost=unit_cost+1 WHERE source_kind='raw_material_price_events' AND source_id=$1",[approvedPrice.event_id]);
   expect((await db.query(priceProofSql,[program.bundle_reference,approvedPrice.event_id])).rows[0].proof).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT altered_price_read_model');await db.query('RELEASE SAVEPOINT altered_price_read_model');}
  expect((await db.query(priceProofSql,[program.bundle_reference,approvedPrice.event_id])).rows[0].proof).toMatchObject({recorded_pricing_metadata_only:true});

  expect(openProof.event_coverage.family_summary.treasury.recorded_effect_count).toBeGreaterThanOrEqual(2);
  expect((final.recorded_source_status as {blockers:string[]}).blockers).toContain('RECORDED_UNIT_HOLDINGS_UNRESOLVED');
  expect(final.recorded_source_status).toMatchObject({unit_opening_holdings_certified:false});
  const unitGroupSql="SELECT private.fiscal_late_sale_unit_group(b,e,p.pin_digest) proof FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id JOIN public.inventory_unit_entries u ON u.id::text=e.source_id AND u.reference_type='sale' AND u.entry_type='sale' JOIN private.fiscal_late_cash_reconciliation_pin p ON p.reconciliation_id=b.cash_id AND p.family='drawer' AND p.payload->>'operation_type'='sale' AND p.payload->>'reference_id'=u.reference_id::text WHERE b.id=$1 AND u.reference_id=$2 AND e.source_kind='inventory_unit_entry'";
  const unitGroup=(await db.query(unitGroupSql,[program.bundle_reference,actualSale.sale_id])).rows[0].proof;
  expect(unitGroup).toMatchObject({recorded_original_sale_unit_group_only:true,recorded_unit_rows:1,recorded_cogs:10,recorded_inventory_credit_kind:'inventory_rm',physical_raw_or_product_stock_certified:false,unit_opening_holdings_certified:false,current_recipe_used:false,refund_unit_group_certified:false});
  expect(openProof.event_coverage.family_summary.inventory_unit_entry.recorded_effect_count).toBeGreaterThanOrEqual(1);
  const lotGroups=(await db.query(unitGroupSql,[program.bundle_reference,lotSale.sale_id])).rows;
  expect(lotGroups).toHaveLength(2);expect(lotGroups[0].proof).toMatchObject({recorded_original_sale_unit_group_only:true,recorded_unit_rows:2,recorded_cogs:16,recorded_inventory_credit_kind:'inventory_rm'});expect(lotGroups[1].proof).toEqual(lotGroups[0].proof);
  await db.query('SAVEPOINT changed_current_unit_recipe');try{
   await db.query('UPDATE public.product_unit_links SET quantity=quantity+1 WHERE product_id=$1',[lotProduct]);
   await db.query('UPDATE public.inventory_units SET cost_price=99 WHERE id=$1',[lotUnit]);
   expect((await db.query(unitGroupSql,[program.bundle_reference,lotSale.sale_id])).rows.map(x=>x.proof)).toEqual(lotGroups.map(x=>x.proof));
  }finally{await db.query('ROLLBACK TO SAVEPOINT changed_current_unit_recipe');await db.query('RELEASE SAVEPOINT changed_current_unit_recipe');}

  expect((await db.query(unitGroupSql.replace('p.pin_digest',"repeat('0',32)"),[program.bundle_reference,actualSale.sale_id])).rows[0].proof).toBeNull();
  await db.query('SAVEPOINT changed_original_unit_movement');try{
   await db.query("UPDATE public.inventory_unit_entries SET quantity=quantity-1 WHERE reference_id=$1 AND reference_type='sale' AND entry_type='sale'",[actualSale.sale_id]);
   expect((await db.query(unitGroupSql,[program.bundle_reference,actualSale.sale_id])).rows[0].proof).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT changed_original_unit_movement');await db.query('RELEASE SAVEPOINT changed_original_unit_movement');}
  await db.query('SAVEPOINT mixed_original_unit_and_physical_sale');try{
   await db.query("INSERT INTO public.inventory_ledger(product_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,reference_id) VALUES($1,$2,$3,-1,10,10,2,1,'sale','sale',$4)",[product,ids.branchA,ids.whA,actualSale.sale_id]);
   expect((await db.query(unitGroupSql,[program.bundle_reference,actualSale.sale_id])).rows[0].proof).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT mixed_original_unit_and_physical_sale');await db.query('RELEASE SAVEPOINT mixed_original_unit_and_physical_sale');}
  await db.query('SAVEPOINT changed_original_unit_cogs');try{
   await db.query("UPDATE public.journal_entry_lines SET debit=debit+1 WHERE journal_entry_id=(SELECT id FROM public.journal_entries WHERE reference_id=$1 AND reference_type='sale') AND account_id=(SELECT account_id FROM public.account_mappings WHERE branch_id=$2 AND semantic_key='cogs')",[actualSale.sale_id,ids.branchA]);
   expect((await db.query(unitGroupSql,[program.bundle_reference,actualSale.sale_id])).rows[0].proof).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT changed_original_unit_cogs');await db.query('RELEASE SAVEPOINT changed_original_unit_cogs');}
  expect((await db.query(unitGroupSql,[program.bundle_reference,actualSale.sale_id])).rows[0].proof).toEqual(unitGroup);
  if(mode==='transaction'){
   expect((await db.query('SELECT sale_id,amount::float8 amount FROM public.customer_payments WHERE id=$1',[creditReceiptId])).rows[0]).toEqual({sale_id:creditSaleId,amount:5});
   expect((await db.query('SELECT purchase_id,amount::float8 amount FROM public.supplier_payments WHERE id=$1',[partySupplierReceiptId])).rows[0]).toEqual({purchase_id:partyPurchaseId,amount:3});
   const apPurchaseSql="SELECT private.fiscal_late_direct_purchase_effect(b,e) proof FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='purchase' AND e.source_id=$2";
   const originalAp=(await db.query(apPurchaseSql,[program.bundle_reference,partyPurchaseId])).rows[0].proof;
   expect(originalAp).toMatchObject({payment_method:'credit',goods_subtotal:7,recorded_funding_total:7,original_ap_funding_total:7,recorded_targeted_later_settlements:3,recorded_document_outstanding:4,cash_funding_reclassified:false,targeted_settlement_proof:{targeted_ap_settlement_only:true}});
   expect((await db.query("SELECT amount::float8 amount,event_type,target_type FROM public.supplier_payment_allocations WHERE supplier_payment_id=$1 AND purchase_id=$2",[partySupplierReceiptId,partyPurchaseId])).rows).toEqual([{amount:3,event_type:'apply',target_type:'purchase'}]);
   expect((await db.query("SELECT l.credit::float8 credit,l.debit::float8 debit FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id JOIN public.account_mappings m ON m.account_id=l.account_id AND m.branch_id=j.branch_id AND m.semantic_key='ap' WHERE j.reference_type='purchase' AND j.reference_id=$1",[partyPurchaseId])).rows).toEqual([{credit:7,debit:0}]);
   await db.query('SAVEPOINT changed_targeted_ap_allocation');try{
    await expect(db.query("UPDATE public.supplier_payment_allocations SET amount=amount+1 WHERE supplier_payment_id=$1",[partySupplierReceiptId])).rejects.toThrow("SUPPLIER_PAYMENT_ALLOCATION_IMMUTABLE");
   }finally{await db.query('ROLLBACK TO SAVEPOINT changed_targeted_ap_allocation');await db.query('RELEASE SAVEPOINT changed_targeted_ap_allocation');}
   await db.query('SAVEPOINT changed_targeted_ap_payment');try{
    await db.query("UPDATE public.supplier_payments SET amount=amount+1 WHERE id=$1",[partySupplierReceiptId]);
    expect((await db.query(apPurchaseSql,[program.bundle_reference,partyPurchaseId])).rows[0].proof).toBeNull();
   }finally{await db.query('ROLLBACK TO SAVEPOINT changed_targeted_ap_payment');await db.query('RELEASE SAVEPOINT changed_targeted_ap_payment');}
   expect((await db.query(apPurchaseSql,[program.bundle_reference,partyPurchaseId])).rows[0].proof).toEqual(originalAp);
   const partyPins=(await db.query("SELECT k.party_kind,k.status,k.recorded_current_document_debt::float8 debt,k.recorded_current_gl::float8 gl FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_party_obligation_pin k ON k.projection_id=b.party_id WHERE b.id=$1 AND k.party_id IN($2,$3) ORDER BY k.party_kind",[program.bundle_reference,creditEmployee,creditSupplier])).rows;
   expect(partyPins).toEqual([{party_kind:'customer',status:'recorded_book_reconciled',debt:15,gl:15},{party_kind:'supplier',status:'recorded_book_reconciled',debt:4,gl:4}]);
   expect(openProof.event_coverage.family_summary.customer_payment).toMatchObject({recorded_effect_count:1,unresolved_count:1});expect(openProof.event_coverage.family_summary.supplier_payment).toMatchObject({recorded_effect_count:1,unresolved_count:1});
   const creditSql="SELECT private.fiscal_late_credit_sale_ar_effect(b,e) proof FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='sale' AND e.source_id=$2";
   const originalCredit=(await db.query(creditSql,[program.bundle_reference,creditSaleId])).rows[0].proof;
   expect(originalCredit).toMatchObject({recorded_credit_sale_ar_effect_only:true,recorded_credit_amount:20,recorded_targeted_collections:5,recorded_document_outstanding:15,cash_effect_from_original_sale:0,card_effect_from_original_sale:0,historical_physical_stock_certified:false});
   const marker=(await db.query("SELECT p.payload FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_cash_reconciliation_pin p ON p.reconciliation_id=b.cash_id WHERE b.id=$1 AND p.family='drawer' AND p.payload->>'reference_id'=$2 AND p.payload->>'operation_type'='sale'",[program.bundle_reference,creditSaleId])).rows[0].payload;
   expect(marker).toMatchObject({classification:'credit_sale_noncash_marker_only',effects:[],recorded_credit_amount:20,cash_effect:0,card_effect:0,card_settlement_certified:false});
   expect(openProof.event_coverage.family_summary.drawer.recorded_metadata_count).toBeGreaterThanOrEqual(1);
   expect(openProof.event_coverage.family_summary.sale.recorded_effect_count).toBeGreaterThanOrEqual(6);expect(openProof.event_coverage.family_summary.inventory_unit_entry.recorded_effect_count).toBeGreaterThanOrEqual(7);
   const creditUnits=(await db.query("SELECT private.fiscal_late_sale_unit_group(b,e,md5(private.fiscal_late_credit_sale_ar_effect(b,parent)::text)) proof FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id JOIN public.inventory_unit_entries u ON u.id::text=e.source_id AND u.reference_type='sale' AND u.entry_type='sale' JOIN private.fiscal_late_existing_event parent ON parent.observation_id=b.observation_id AND parent.branch_id=e.branch_id AND parent.source_kind='sale' AND parent.source_id=u.reference_id::text WHERE b.id=$1 AND e.source_kind='inventory_unit_entry' AND u.reference_id=$2",[program.bundle_reference,creditSaleId])).rows[0].proof;
   expect(creditUnits).toMatchObject({recorded_original_sale_unit_group_only:true,recorded_cogs:10,physical_raw_or_product_stock_certified:false,unit_opening_holdings_certified:false});
   await db.query('SAVEPOINT changed_credit_marker');try{await db.query("UPDATE public.shift_operations SET amount=1 WHERE reference_type='sale' AND reference_id=$1",[creditSaleId]);expect((await db.query(creditSql,[program.bundle_reference,creditSaleId])).rows[0].proof).toBeNull();}finally{await db.query('ROLLBACK TO SAVEPOINT changed_credit_marker');await db.query('RELEASE SAVEPOINT changed_credit_marker');}
   await db.query('SAVEPOINT changed_credit_collection');try{await db.query('UPDATE public.customer_payments SET amount=amount+1 WHERE id=$1',[creditReceiptId]);expect((await db.query(creditSql,[program.bundle_reference,creditSaleId])).rows[0].proof).toBeNull();}finally{await db.query('ROLLBACK TO SAVEPOINT changed_credit_collection');await db.query('RELEASE SAVEPOINT changed_credit_collection');}
   expect((await db.query(creditSql,[program.bundle_reference,creditSaleId])).rows[0].proof).toEqual(originalCredit);
  }
  expect(openProof.event_coverage.family_summary.sale.recorded_effect_count).toBeGreaterThanOrEqual(3);
  const refundProofSql="SELECT private.fiscal_late_cumulative_refund_effect(b,e,p.pin_digest) proof FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id JOIN private.fiscal_late_cash_reconciliation_pin p ON p.reconciliation_id=b.cash_id AND p.family='drawer' AND p.payload->>'operation_type'='sale' AND p.payload->>'reference_id'=e.source_id WHERE b.id=$1 AND e.source_kind='sale' AND e.source_id=$2";
  const repeatedProof=(await db.query(refundProofSql,[program.bundle_reference,refundSale.sale_id])).rows[0].proof;
  if(mode==='committed')expect(repeatedProof).toMatchObject({recorded_cumulative_refund_only:true,recorded_original_total:60,recorded_refunded_total:40,recorded_refund_methods:{cash:10,card:30}});
  else expect(repeatedProof).toBeNull(); // Same transaction timestamps are ambiguous; do not invent grouping.
  if(mode==='committed'){
   await db.query('SAVEPOINT changed_cumulative_refund');try{
    await db.query('UPDATE public.sales SET refunded_amount=refunded_amount+1 WHERE id=$1',[refundSale.sale_id]);
    expect((await db.query(refundProofSql,[program.bundle_reference,refundSale.sale_id])).rows[0].proof).toBeNull();
   }finally{await db.query('ROLLBACK TO SAVEPOINT changed_cumulative_refund');await db.query('RELEASE SAVEPOINT changed_cumulative_refund');}
   expect((await db.query(refundProofSql,[program.bundle_reference,refundSale.sale_id])).rows[0].proof).toEqual(repeatedProof);
  }
  const refundProof=(await db.query(refundProofSql,[program.bundle_reference,singleRefundSale.sale_id])).rows[0].proof;
  expect(refundProof).toMatchObject({recorded_cumulative_refund_only:true,recorded_refunded_total:20,recorded_original_total:40,recorded_refund_methods:{cash:5,card:15},tax_policy_certified:false,ledger_repaired:false,source_replayed:false});
  await db.query('SAVEPOINT missing_original_refund_drawer');try{
   await db.query("DELETE FROM public.shift_operations WHERE id=(SELECT id FROM public.shift_operations WHERE reference_id=$1 AND operation_type='refund' LIMIT 1)",[singleRefundSale.sale_id]);
   expect((await db.query(refundProofSql,[program.bundle_reference,singleRefundSale.sale_id])).rows[0].proof).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT missing_original_refund_drawer');await db.query('RELEASE SAVEPOINT missing_original_refund_drawer');}
  expect((await db.query(refundProofSql,[program.bundle_reference,singleRefundSale.sale_id])).rows[0].proof).toEqual(refundProof);
  const taxSaleProofSql="SELECT private.fiscal_late_sale_money_effect(b,e) proof FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='sale' AND e.source_id=$2";
  expect((await db.query(taxSaleProofSql,[program.bundle_reference,taxSale.sale_id])).rows[0].proof).toMatchObject({recorded_invoice_money_only:true,recorded_subtotal:20,recorded_discount:2,recorded_tax:1.8,recorded_funding_total:19.8,updated_tax_policy_used:false,stock_valuation_certified:false});
  await db.query('SAVEPOINT changed_recorded_tax_sale');try{
   await db.query('UPDATE public.sales SET tax_amount=3 WHERE id=$1',[taxSale.sale_id]);
   expect((await db.query(taxSaleProofSql,[program.bundle_reference,taxSale.sale_id])).rows[0].proof).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT changed_recorded_tax_sale');await db.query('RELEASE SAVEPOINT changed_recorded_tax_sale');}
  expect(openProof.event_coverage.family_summary.sale_payment.recorded_effect_count).toBeGreaterThanOrEqual(2);
  expect(openProof.event_coverage.family_summary.purchase.recorded_effect_count).toBeGreaterThanOrEqual(2);
  expect(openProof.event_coverage.family_summary.purchase_item.recorded_effect_count).toBeGreaterThanOrEqual(2);
  expect(openProof.event_coverage.family_summary.purchase.unresolved_count).toBeGreaterThan(0);
  await db.query("SELECT set_config('app.user_id',$1,true)",[owner]);
  const purchaseEffects=await db.query("SELECT e.source_id,private.fiscal_late_direct_purchase_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='purchase' AND e.source_id=ANY($2::text[])",[program.bundle_reference,[actualPurchase.purchase_id,actualCashPurchase.purchase_id,taxPurchase.purchase_id,discountPurchase.purchase_id,rawPurchase.purchase_id,mixedPurchase.purchase_id]]);
  expect(purchaseEffects.rows.find(x=>x.source_id===actualPurchase.purchase_id)).toMatchObject({effect:{recorded_effects_only:true,payment_method:'credit'}});
  expect(purchaseEffects.rows.find(x=>x.source_id===actualCashPurchase.purchase_id)).toMatchObject({effect:{recorded_effects_only:true,payment_method:'cash'}});
  expect(purchaseEffects.rows.find(x=>x.source_id===taxPurchase.purchase_id)).toMatchObject({effect:{recorded_effects_only:true,goods_subtotal:7,recorded_tax:1,recorded_discount:0,recorded_funding_total:8}});
  expect(purchaseEffects.rows.find(x=>x.source_id===discountPurchase.purchase_id)).toMatchObject({effect:{recorded_effects_only:true,goods_subtotal:7,recorded_tax:1,recorded_discount:2,recorded_funding_total:6}});
  const taxProofSql="SELECT private.fiscal_late_direct_purchase_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='purchase' AND e.source_id=$2";
  await db.query('SAVEPOINT changed_original_tax_purchase');try{
   await db.query('UPDATE public.purchases SET tax_amount=2 WHERE id=$1',[taxPurchase.purchase_id]);
   expect((await db.query(taxProofSql,[program.bundle_reference,taxPurchase.purchase_id])).rows[0].effect).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT changed_original_tax_purchase');await db.query('RELEASE SAVEPOINT changed_original_tax_purchase');}
  expect((await db.query(taxProofSql,[program.bundle_reference,taxPurchase.purchase_id])).rows[0].effect).toMatchObject({recorded_tax:1,recorded_funding_total:8});
  expect(purchaseEffects.rows.find(x=>x.source_id===rawPurchase.purchase_id)).toMatchObject({effect:{recorded_effects_only:true,payment_method:'credit'}});
  expect(purchaseEffects.rows.find(x=>x.source_id===mixedPurchase.purchase_id)).toMatchObject({effect:{recorded_effects_only:true,payment_method:'credit',items:expect.arrayContaining([expect.any(Object),expect.any(Object)])}});
  const grnEffects=await db.query("SELECT e.source_id,private.fiscal_late_product_grn_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='purchase_receipt' AND e.source_id=ANY($2::text[])",[program.bundle_reference,[grn1.receipt_id,grn2.receipt_id]]);
  expect(grnEffects.rows.find(x=>x.source_id===grn1.receipt_id)).toMatchObject({effect:{stock_effects_only:true,receipt_recorded_value:7}});
  expect(grnEffects.rows.find(x=>x.source_id===grn2.receipt_id)).toMatchObject({effect:{stock_effects_only:true,receipt_recorded_value:14}});
  const mirrorSql="SELECT private.fiscal_late_direct_purchase_stock_mirror_metadata(b,e,private.fiscal_late_direct_purchase_effect(b,parent)) proof FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id JOIN public.stock_transactions t ON t.id::text=e.source_id JOIN private.fiscal_late_existing_event parent ON parent.observation_id=b.observation_id AND parent.branch_id=e.branch_id AND parent.source_kind='purchase' AND parent.source_role='document' AND parent.source_id=t.reference_id::text WHERE b.id=$1 AND e.source_kind='stock_transaction' AND t.reference_id=$2";
  const purchaseMirror=(await db.query(mirrorSql,[program.bundle_reference,actualPurchase.purchase_id])).rows[0].proof;
  expect(purchaseMirror).toMatchObject({recorded_stock_mirror_only:true,financial_posting_certified:false,stock_movement_counted_again:false});
  expect((await db.query(mirrorSql,[program.bundle_reference,taxPurchase.purchase_id])).rows[0].proof).toMatchObject({recorded_stock_mirror_only:true,financial_posting_certified:false});
  expect(openProof.event_coverage.family_summary.stock_transaction.recorded_metadata_count).toBeGreaterThanOrEqual(4);
  await db.query('SAVEPOINT changed_purchase_mirror');try{
   await db.query("UPDATE public.stock_transactions SET after_quantity=after_quantity+1 WHERE reference_type='purchase' AND reference_id=$1",[actualPurchase.purchase_id]);
   expect((await db.query(mirrorSql,[program.bundle_reference,actualPurchase.purchase_id])).rows[0].proof).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT changed_purchase_mirror');await db.query('RELEASE SAVEPOINT changed_purchase_mirror');}
  await db.query('SAVEPOINT duplicate_purchase_mirror');try{
   await db.query("INSERT INTO public.stock_transactions(product_id,warehouse_id,branch_id,transaction_type,component_flow,reference_type,reference_id,quantity,before_quantity,after_quantity,unit_cost,created_by,created_at) SELECT product_id,warehouse_id,branch_id,transaction_type,component_flow,reference_type,reference_id,quantity,before_quantity,after_quantity,unit_cost,created_by,created_at FROM public.stock_transactions WHERE reference_type='purchase' AND reference_id=$1",[actualPurchase.purchase_id]);
   expect((await db.query(mirrorSql,[program.bundle_reference,actualPurchase.purchase_id])).rows[0].proof).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT duplicate_purchase_mirror');await db.query('RELEASE SAVEPOINT duplicate_purchase_mirror');}
  expect((await db.query(mirrorSql,[program.bundle_reference,actualPurchase.purchase_id])).rows[0].proof).toEqual(purchaseMirror);
  expect(openProof.event_coverage.family_summary.purchase_receipt.recorded_effect_count).toBeGreaterThanOrEqual(2);
  expect(openProof.event_coverage.family_summary.purchase_receipt_item.recorded_effect_count).toBeGreaterThanOrEqual(2);
  const poEffects=await db.query("SELECT e.source_id,private.fiscal_late_complete_product_po_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='purchase' AND e.source_id=ANY($2::text[])",[program.bundle_reference,[po.purchase_id,pendingPo.purchase_id]]);
  expect(poEffects.rows.find(x=>x.source_id===po.purchase_id)).toMatchObject({effect:{recorded_effects_only:true,ap_effect_workdate:expect.any(String),receipts:expect.arrayContaining([expect.objectContaining({receipt_id:grn1.receipt_id}),expect.objectContaining({receipt_id:grn2.receipt_id})])}});
  expect(poEffects.rows.find(x=>x.source_id===pendingPo.purchase_id)).toMatchObject({effect:null});
  const pendingStock=await db.query("SELECT private.fiscal_late_product_grn_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='purchase_receipt' AND e.source_id=$2",[program.bundle_reference,pendingGrn.receipt_id]);
  expect(pendingStock.rows[0].effect).toMatchObject({stock_effects_only:true,receipt_recorded_value:7});
  const transferEffects=await db.query("SELECT e.source_role,private.fiscal_late_internal_transfer_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='warehouse_transfer' AND e.source_id=$2",[program.bundle_reference,transfer.transfer_id]);
  expect(transferEffects.rows).toHaveLength(2);
  expect(transferEffects.rows.every(x=>x.effect?.both_warehouse_effects_bound===true)).toBe(true);
  expect(transferEffects.rows[0].effect).toEqual(transferEffects.rows[1].effect);
  const rawTransferEffects=await db.query("SELECT e.source_role,private.fiscal_late_internal_transfer_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='warehouse_transfer' AND e.source_id=$2",[program.bundle_reference,rawTransfer.transfer_id]);
  expect(rawTransferEffects.rows).toHaveLength(2);
  expect(rawTransferEffects.rows.every(x=>x.effect?.both_warehouse_effects_bound===true)).toBe(true);
  expect(openProof.event_coverage.family_summary.warehouse_transfer.recorded_effect_count).toBeGreaterThanOrEqual(4);
  const countEffects=await db.query("SELECT e.source_id,private.fiscal_late_applied_count_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='stock_count' AND e.source_id=ANY($2::text[])",[program.bundle_reference,[productCount,rawCount]]);
  expect(countEffects.rows.find(x=>x.source_id===productCount)).toMatchObject({effect:{recorded_effects_only:true,recorded_signed_value:7}});
  expect(countEffects.rows.find(x=>x.source_id===rawCount)).toMatchObject({effect:{recorded_effects_only:true,recorded_signed_value:-6}});
  const priceIdentity=await db.query("SELECT p.id FROM public.raw_material_price_events p JOIN public.inventory_ledger l ON l.raw_material_id=p.raw_material_id AND l.approved_price_ref=p.reference_number AND l.approved_price_at=p.priced_at WHERE l.reference_type='stock_count' AND l.reference_id=$1 AND p.branch_id=$2",[rawCount,ids.branchA]);
  expect(priceIdentity.rows).toHaveLength(1);
  await db.query('SAVEPOINT raw_count_price_changed');try{
   await db.query("UPDATE public.raw_material_price_events SET priced_at=priced_at+interval '1 day' WHERE id=$1",[priceIdentity.rows[0].id]);
   expect((await db.query("SELECT private.fiscal_late_applied_count_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='stock_count' AND e.source_id=$2",[program.bundle_reference,rawCount])).rows[0].effect).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT raw_count_price_changed');await db.query('RELEASE SAVEPOINT raw_count_price_changed');}

  const wasteEffects=await db.query("SELECT private.fiscal_late_approved_product_waste_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='waste' AND e.source_id=$2",[program.bundle_reference,wasteId]);
  expect(wasteEffects.rows[0].effect).toMatchObject({recorded_stock_effect_only:true,recorded_signed_quantity:-1,recorded_signed_value:-7,historical_fifo_lots_proven:false,journal_present:false});
  await db.query('SAVEPOINT waste_source_changed');try{
   await db.query("UPDATE public.inventory_movements SET quantity=quantity-1 WHERE reference_id=$1 AND movement_type='waste'",[wasteId]);
   expect((await db.query("SELECT private.fiscal_late_approved_product_waste_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='waste' AND e.source_id=$2",[program.bundle_reference,wasteId])).rows[0].effect).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT waste_source_changed');await db.query('RELEASE SAVEPOINT waste_source_changed');}
  const bankEffects=await db.query("SELECT e.source_id,private.fiscal_late_completed_bank_match_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='bank_reconciliation' AND e.source_id=ANY($2::text[])",[program.bundle_reference,[bankR.reconciliation_id,unmatchedR.reconciliation_id]]);
  expect(bankEffects.rows.find(x=>x.source_id===bankR.reconciliation_id)).toMatchObject({effect:{recorded_matching_only:true,matched_recorded_total:5,external_statement_verified:false,physical_balance_verified:false}});
  expect(bankEffects.rows.find(x=>x.source_id===unmatchedR.reconciliation_id)).toMatchObject({effect:null});
  await db.query('SAVEPOINT bank_source_changed');try{
   await db.query("UPDATE public.journal_entry_lines SET debit=debit+1 WHERE journal_entry_id=$1 AND account_id=$2",[bankJournal,ids.coaBankA]);
   expect((await db.query("SELECT private.fiscal_late_completed_bank_match_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='bank_reconciliation' AND e.source_id=$2",[program.bundle_reference,bankR.reconciliation_id])).rows[0].effect).toBeNull();
  }finally{await db.query('ROLLBACK TO SAVEPOINT bank_source_changed');await db.query('RELEASE SAVEPOINT bank_source_changed');}
  expect(openProof.event_coverage.family_summary.bank_reconciliation.recorded_effect_count).toBe(1);
  expect(openProof.event_coverage.family_summary.bank_statement_line.recorded_effect_count).toBe(1);
  expect(openProof.event_coverage.family_summary.waste.recorded_effect_count).toBeGreaterThanOrEqual(1);
  expect(openProof.event_coverage.family_summary.waste_movement.recorded_effect_count).toBeGreaterThanOrEqual(1);
  expect(openProof.event_coverage.family_summary.stock_count.recorded_effect_count).toBeGreaterThanOrEqual(2);
  // Inventory-unit/component ledger entries are distinct from proven physical stock.
  // Their existence cannot certify the complete inventory movement or final close.
  expect(openProof.event_coverage.financial_complete).toBe(false);
  expect(openProof.old_origin_count).toBeGreaterThan(0);
  expect(openProof.new_origin_count).toBeGreaterThan(0);
  expect(openProof.current_source_count).toBe(openProof.old_origin_count+openProof.new_origin_count+openProof.unresolved_count);
  expect(final.open_work_boundaries).toEqual([expect.objectContaining({branch_id:ids.branchA,available:true,old_origin_count:openProof.old_origin_count,new_origin_count:openProof.new_origin_count,unresolved_count:openProof.unresolved_count,offline_queue_verified:false,event_count:expectedEvents,recorded_effect_count:openProof.event_coverage.recorded_effect_count,recorded_metadata_count:openProof.event_coverage.recorded_metadata_count,event_unresolved_count:openProof.event_coverage.event_unresolved_count})]);

  expect(await write(bind,[...finalArgs,final.preview_digest,bindReq,true])).toMatchObject({success:true,binding_reference:binding.binding_reference});
  // A legitimate new operational posting after review invalidates the recorded program bundle.
  // The owner must obtain a fresh source view; no booking is replayed or adjusted.
  await db.query('SAVEPOINT changed_program');
  const posting=await write('SELECT public.process_treasury_deposit($1,$2,$3,$4) r',[ids.branchA,cashId,12,'QA new operational movement']);
  expect(posting,JSON.stringify(posting)).toMatchObject({success:true});
  await db.query("SELECT set_config('app.user_id',$1,true)",[owner]);
  const current=(await db.query("SELECT private.fiscal_owner_program_bundle_current($1,b) current FROM private.fiscal_owner_program_balance_bundle b WHERE id=$2",[ids.branchA,program.bundle_reference])).rows[0];
  expect(current.current).toBe(false);
  const staleProgram=await write(finalRead,finalArgs);
  expect(staleProgram.success).toBe(false);
  expect(['FISCAL_FINAL_REVIEW_PROGRAM_CHANGED','FISCAL_FINAL_REVIEW_SOURCE_CHANGED']).toContain(staleProgram.error);
  expect(await write(bind,[...finalArgs,final.preview_digest,randomUUID(),true])).toMatchObject({success:false});
  await db.query("SELECT set_config('app.user_id',$1,true)",[owner]);
  expect((await db.query('SELECT private.fiscal_confirm_late_owner_reporting_plan($1,$2,$3,$4) r',[...finalArgs,randomUUID()])).rows[0].r).toMatchObject({success:false});
  await db.query('ROLLBACK TO SAVEPOINT changed_program');
  await db.query("SELECT set_config('app.user_id',$1,true)",[owner]);
  expect((await db.query('SELECT private.fiscal_late_owner_plan_final_gate($1,$2,$3) r',finalArgs)).rows[0].r).toMatchObject({success:false,source_readiness_digest:reviewedSource.source_readiness_digest,source_blockers:reviewedSource.blockers});
  await db.query('RESET app.user_id');
  // Normalizing timestamps is not permission to accept a changed historical report.
  await db.query('SAVEPOINT changed_terminal');
  await db.query("UPDATE public.daily_closes SET report_snapshot=report_snapshot||jsonb_build_object('cash_after_outflows',999) WHERE branch_id=$1 AND business_date=$2",[ids.branchA,end]);
  await db.query("SELECT set_config('app.user_id',$1,true)",[owner]);
  const terminal=(await db.query("SELECT private.fiscal_late_existing_windows(a,statement_timestamp()) windows FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_observed_archive a ON a.id=b.archive_id WHERE b.id=$1",[program.bundle_reference])).rows[0].windows;
  expect(terminal).toEqual(expect.arrayContaining([expect.objectContaining({branch:ids.branchA,terminal_valid:false,terminal_digest:null})]));
  expect(await write(bind,[...finalArgs,final.preview_digest,randomUUID(),true])).toMatchObject({success:false});
  await db.query('ROLLBACK TO SAVEPOINT changed_terminal');
  const alternate={[cardKey]:{mode:'documented_none',all_providers:true,document_date:opening,reference:'QA changed documented none'}};
  const newer=await write('SELECT public.save_owner_period_card_settlement_candidates($1,$2,$3,$4,$5,$6,$7::jsonb) r',[ids.branchA,start,end,cardScope.scope_digest,randomUUID(),'branches',JSON.stringify(alternate)]);
  expect(newer).toMatchObject({success:true,scope_complete:true});
  const changed=await write(finalRead,finalArgs);expect(changed).toMatchObject({success:true,card_candidate_reference:newer.reference});expect(changed.preview_digest).not.toBe(final.preview_digest);
  expect(await write(bind,[...finalArgs,final.preview_digest,randomUUID(),true])).toMatchObject({success:false,error:'FISCAL_FINAL_REVIEW_EVIDENCE_CHANGED_OR_MISSING'});
  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_owner_final_review_binding WHERE plan_id=$1",[plan.plan_reference])).rows[0].n).toBe(1);
  await db.query("SELECT set_config('app.user_id',$1,true)",[owner]);
  const gate=(await db.query('SELECT private.fiscal_late_owner_plan_final_gate($1,$2,$3) r',finalArgs)).rows[0].r;
  expect(gate).toMatchObject({success:false,ready:false,receipt_created:false});
  await db.query("RESET app.user_id");
  expect((await db.query("SELECT md5(to_jsonb(t)::text) digest FROM public.treasury_accounts t WHERE id=$1",[cashId])).rows).toEqual(original);
  expect((await db.query("SELECT id,md5(to_jsonb(d)::text) digest FROM public.daily_closes d WHERE branch_id=$1",[ids.branchA])).rows).toEqual(old);
  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1",[org])).rows[0].n).toBe(0);
  expect((await db.query("SELECT has_function_privilege('anon','public.import_fiscal_owner_saved_opening_candidates(uuid,uuid,text,uuid,text,uuid,uuid)','EXECUTE') anon,has_function_privilege('service_role','public.import_fiscal_owner_saved_opening_candidates(uuid,uuid,text,uuid,text,uuid,uuid)','EXECUTE') service")).rows[0]).toEqual({anon:false,service:false});
 });
});
