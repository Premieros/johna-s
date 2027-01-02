import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
import {installApprovedRawWriterFixture} from './approvedRawWriterFixture';
const url=getDbUrl(),local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('whole recorded stock carry from actual current count without replay',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',today='',through='',raw='',product='',rawOldLedger='',prodOldLedger='';
 async function q(sql:string,p:unknown[]=[]){return (await db.query(sql,p)).rows;}
 async function row(sql:string,p:unknown[]=[]){return String((await q(sql,p))[0].id);}
 async function native(sql:string,args:unknown[]){const r=await runAsPersist(db,ids.users.owner,sql,args);expect(r.error).toBeUndefined();const v=r.rows[0].r as Record<string,unknown>;expect(v,JSON.stringify(v)).toMatchObject({success:true});return v;}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query("BEGIN; SET LOCAL timezone='UTC'");
  await installApprovedRawWriterFixture(db,url!);ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await q("SELECT organization_id FROM public.branches WHERE id=$1",[ids.branchA]))[0].organization_id;
  const day=(await q("SELECT d::text current_day,(d-1)::text closed_day FROM (SELECT ((statement_timestamp() AT TIME ZONE 'Africa/Cairo')-interval '3 hours')::date d)x"))[0];
  today=day.current_day;through=day.closed_day;
  const old=(await q("SELECT (($1::date+time '12:00') AT TIME ZONE 'Africa/Cairo') old_at",[through]))[0].old_at as Date;
  const start=(await q("SELECT (($1::date+time '03:00') AT TIME ZONE 'Africa/Cairo') starts",[through]))[0].starts as Date;
  const cutoff=(await q("SELECT (($1::date+time '03:00') AT TIME ZONE 'Africa/Cairo') cutoff",[today]))[0].cutoff as Date;
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','accounting.treasury.transfer','inventory.view','inventory.ledger.view','warehouses.view','raw_materials.view','raw_materials.manage','reports.costing','inventory.count.create','inventory.count.submit','inventory.count.approve','inventory.count.apply','inventory.adjust','shifts.report.shift','shifts.day_close','customers.view','suppliers.view','pos.view','pos.kds_view','shifts.view','waste.view','approvals.review','purchases.view','purchases.requests','purchases.rfq','purchases.receiving','production.manage'])]);
  await q("INSERT INTO public.branch_settings(branch_id,currency,business_day_mode,business_day_start,business_day_end,updated_at) VALUES($1,'EGP','fixed_time','03:00','03:00',$2) ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=excluded.business_day_mode,business_day_start=excluded.business_day_start,business_day_end=excluded.business_day_end,currency='EGP',updated_at=excluded.updated_at",[ids.branchA,start]);
  // For the same configured 03:00 workday, a post-midnight transaction
  // belongs to the prior business date until the actual cutoff.
  const midnight=(await q("SELECT private.current_fixed_business_date($1,($2::date+time '02:59:59') AT TIME ZONE 'Africa/Cairo')::text before,private.current_fixed_business_date($1,($2::date+time '03:00:00') AT TIME ZONE 'Africa/Cairo')::text after",[ids.branchA,today]))[0];
  expect(midnight).toEqual({before:through,after:today});
  await q("INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at) VALUES($1,$2,$3,transaction_timestamp()) ON CONFLICT(branch_id) DO UPDATE SET business_date=excluded.business_date,started_at=excluded.started_at,updated_at=excluded.updated_at",[ids.branchA,today,cutoff]);
  await row("INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot) VALUES($1,$2,'closed',$3::timestamptz+interval '1 minute',$3::timestamptz+interval '1 minute',$4::jsonb) RETURNING id",[ids.branchA,through,cutoff,JSON.stringify({business_day_mode:'fixed_time',window_start:start.toISOString(),window_end:cutoff.toISOString(),cash_after_outflows:0,payment_methods:[],currency:'EGP'})]);
  const unit=await row("INSERT INTO public.units(code,name,symbol,is_active) VALUES($1,'QA stock carry unit','qa',true) RETURNING id",['QA-ST-'+randomUUID()]);
  raw=await row("INSERT INTO public.raw_materials(code,name,branch_id,unit_id,default_cost,is_active,created_at) VALUES($1,'QA raw carry',$2,$3,5,true,$4) RETURNING id",['QA-R-'+randomUUID(),ids.branchA,unit,old]);
  const purchase=await row("INSERT INTO public.purchases(invoice_number,branch_id,warehouse_id,supplier_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at,approved_at) VALUES($1,$2,$3,$4,25,0,0,25,25,'cash','completed',$5,$5) RETURNING id",[randomUUID(),ids.branchA,ids.whA,ids.suppA,old]);
  await q("INSERT INTO public.raw_material_inventory(raw_material_id,branch_id,quantity,avg_cost) VALUES($1,$2,5,5)",[raw,ids.branchA]);
  await q("INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type,source_id,created_at) VALUES($1,$2,$3,$4,5,5,'purchase',$5,$6)",[raw,ids.branchA,ids.whA,'QA-RAW-LOT',purchase,old]);
  rawOldLedger=await row("INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,reference_id,created_at) VALUES($1,$2,$3,5,5,25,0,5,'purchase','purchase',$4,$5) RETURNING id",[raw,ids.branchA,ids.whA,purchase,old]);
  await q("INSERT INTO private.raw_cost_v2_activated_coordinates(branch_id,activation_note,activated_at) VALUES($1,'owned rollback-only synthetic original branch policy',$2) ON CONFLICT DO NOTHING",[ids.branchA,old]);
  await native("SELECT public.set_raw_material_price($1,$2,$3,$4) r",[raw,ids.branchA,7,'QA actual approved new price']);
  expect((await q("SELECT unit_cost::float8 cost,price_source source FROM private.stock_count_raw_price($1,ARRAY[$2]::uuid[],statement_timestamp())",[ids.branchA,raw]))[0]).toEqual({cost:7,source:'pricing'});
  product=await row("INSERT INTO public.products(name,branch_id,cost_price,sale_price,is_active,created_at) VALUES('QA product carry',$1,10,20,true,$2) RETURNING id",[ids.branchA,old]);
  await q("INSERT INTO public.inventory(product_id,warehouse_id,branch_id,quantity) VALUES($1,$2,$3,5)",[product,ids.whA,ids.branchA]);
  await q("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,created_at) VALUES($1,$2,$3,'QA-PRODUCT-LOT',5,10,$4)",[product,ids.whA,ids.branchA,old]);
  prodOldLedger=await row("INSERT INTO public.inventory_ledger(product_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,created_at) VALUES($1,$2,$3,5,10,50,0,5,'adjustment','opening',$4) RETURNING id",[product,ids.branchA,ids.whA,old]);
  async function count(item:Record<string,unknown>){
   const create=await native("SELECT public.create_stock_count($1,$2,'cycle','QA current count',$3::jsonb) r",[ids.branchA,ids.whA,JSON.stringify([item])]);
   const id=create.stock_count_id;
   await native('SELECT public.submit_stock_count($1) r',[id]);await native('SELECT public.approve_stock_count($1) r',[id]);await native('SELECT public.apply_stock_count($1) r',[id]);
  }
  await count({raw_material_id:raw,counted_quantity:7,reason:'QA actual count'});
  await count({product_id:product,counted_quantity:7,reason:'QA actual count'});
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('pins old raw and product recorded quantity, later native count movements, old approved raw price and explicitly unverified old product lot value',async ctx=>{
  if(!available)return ctx.skip();
  const aResult=await runAsPersist(db,ids.users.owner,'SELECT public.prepare_fiscal_late_observed_archive($1,$2,$3,$4) r',[ids.branchA,through,through,randomUUID()]);
  expect(aResult.error).toBeUndefined();const a=aResult.rows[0].r as {archive_reference:string;source_digest:string};expect(a,JSON.stringify(a)).toMatchObject({success:true});
  const hashes=await q("SELECT id,md5(to_jsonb(x)::text) digest FROM public.inventory_ledger x WHERE id=ANY($1::bigint[]) ORDER BY id",[[rawOldLedger,prodOldLedger]]);
  await q("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
  expect((await q("SELECT private.fiscal_late_coordinate_permissions() ok"))[0].ok).toBe(true);
  const obs=(await q("SELECT private.fiscal_prepare_late_existing_event_observation($1,$2,$3,$4) r",[ids.branchA,a.archive_reference,a.source_digest,randomUUID()]))[0].r;expect(obs,JSON.stringify(obs)).toMatchObject({success:true,ready:false});
  const core=(await q("SELECT private.fiscal_prepare_late_existing_core_projection($1,$2,$3) r",[ids.branchA,obs.observation_reference,randomUUID()]))[0].r;expect(core,JSON.stringify(core)).toMatchObject({success:true,ready:false});
  const sql='SELECT private.fiscal_prepare_late_stock_carry_projection($1,$2,$3,$4) r',args=[ids.branchA,obs.observation_reference,core.projection_reference,randomUUID()];
  const proof=(await q(sql,args))[0].r;expect(proof,JSON.stringify(proof)).toMatchObject({success:true,recorded_stock_candidate_only:true,ready:false,receipt_created:false});
  const reader='SELECT private.fiscal_late_stock_carry_coordinate_report($1,$2,$3,$4,$5) r';
  const r=(await q(reader,[ids.branchA,proof.projection_reference,'raw',raw,ids.whA]))[0].r;
  expect(r,JSON.stringify(r)).toMatchObject({success:true,quantity_status:'recorded_quantity_reconciled',recorded_current_lot_quantity:7,recorded_old_quantity_candidate:5,verified_new_quantity_movement:2,verified_new_recorded_value_movement:14,value_status:'recorded_approved_price_candidate',recorded_old_value_candidate:25});
  const p=(await q(reader,[ids.branchA,proof.projection_reference,'product',product,ids.whA]))[0].r;
  expect(p,JSON.stringify(p)).toMatchObject({success:true,quantity_status:'recorded_quantity_reconciled',recorded_current_lot_quantity:7,recorded_old_quantity_candidate:5,verified_new_quantity_movement:2,value_status:'unresolved',recorded_old_value_candidate:null});
  expect((await q(sql,args))[0].r).toEqual(proof);
  const terminal='SELECT private.fiscal_late_stock_terminal_coordinate($1,$2,$3,$4,$5,$6) r';
  const rawArgs=[ids.branchA,proof.projection_reference,'raw',raw,ids.whA,through];
  const rawTerminal=(await q(terminal,rawArgs))[0].r;
  expect(rawTerminal).toMatchObject({success:true,terminal_date:through,opening_date:today,terminal_quantity:5,terminal_recorded_value:25,recorded_currency:'EGP',new_movement_quantity_as_observed:2,quantity_as_observed:7,new_recorded_movement_value_as_observed:14,receipt_bound:false,physical_count_verified:false,current_balance:false,complete:false});
  expect((await q(terminal,[ids.branchA,proof.projection_reference,'product',product,ids.whA,through]))[0].r).toMatchObject({success:true,terminal_quantity:5,terminal_recorded_value:null});
  expect((await q(terminal,[ids.branchA,proof.projection_reference,'raw',raw,ids.whB,through]))[0].r).toMatchObject({success:false});
  expect((await q(terminal,[...rawArgs.slice(0,5),today]))[0].r).toMatchObject({success:false});
  expect((await q('SELECT private.fiscal_late_stock_terminal_receipt($1,$2,$3,$4,$5) r',[ids.branchA,randomUUID(),'raw',raw,ids.whA]))[0].r).toMatchObject({success:false,error:'FISCAL_STOCK_RECEIPT_REQUIRED'});
  await q('SAVEPOINT later_catalog');try{
   await q('UPDATE public.raw_materials SET default_cost=99 WHERE id=$1',[raw]);
   expect((await q(terminal,rawArgs))[0].r).toEqual(rawTerminal);
  }finally{await q('ROLLBACK TO SAVEPOINT later_catalog');await q('RELEASE SAVEPOINT later_catalog');}

  await q("RESET app.user_id");
  expect(await q("SELECT id,md5(to_jsonb(x)::text) digest FROM public.inventory_ledger x WHERE id=ANY($1::bigint[]) ORDER BY id",[[rawOldLedger,prodOldLedger]])).toEqual(hashes);
  expect((await q("SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1",[org]))[0].n).toBe(0);
 });
});
