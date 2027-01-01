import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success?:boolean;error?:string;detail?:string;transfer_id?:string;status?:string};
describe.skipIf(!local)('Jonas inactive prospective selected same-branch warehouse transfer projection (rollback only)',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org:string,otherOrg:string,secondWh:string,today:string;
 const product=randomUUID(),oldDate='2026-09-01',oldStamp='2026-09-01T09:30:00Z';
 async function q(sql:string,args:unknown[]=[]){return (await db.query(sql,args)).rows;}
 async function call(actor:string,sql:string,args:unknown[]){
  await db.query('SAVEPOINT qa_transfer_rpc');
  try{const r=await runAsPersist(db,actor,sql,args);
   if(r.error){await db.query('ROLLBACK TO SAVEPOINT qa_transfer_rpc');await db.query('RESET ROLE');await db.query('RESET app.user_id');}
   expect(r.error).toBeUndefined();return r.rows[0].r as Result;
  }finally{await db.query('RELEASE SAVEPOINT qa_transfer_rpc');}
 }
 const manager=()=>ids.users.branch_manager;
 const create=async(quantity:number)=>{
  const r=await call(manager(),"SELECT public.create_warehouse_transfer($1,$2,$3,$4::jsonb,'QA transfer',NULL) r",[ids.whA,secondWh,ids.branchA,JSON.stringify([{item_type:'product',item_id:product,destination_item_id:product,quantity,unit_cost:999}])]);
  expect(r).toMatchObject({success:true});return r.transfer_id!;
 };
 const createBound=async(quantity:number,op=randomUUID())=>{
  const packet=JSON.stringify([{item_type:'product',item_id:product,destination_item_id:product,quantity,unit_cost:999}]);
  const basis=await call(manager(),'SELECT public.get_fiscal_transfer_request_state($1,$2,$3,$4::jsonb) r',[ids.branchA,ids.whA,secondWh,packet]);
  expect(basis).toMatchObject({success:true,mode:'fiscal',ready:true,business_date:today});
  const args=[op,ids.branchA,today,ids.whA,secondWh,packet,'QA transfer',null];
  const sql='SELECT public.process_fiscal_transfer_request($1,$2,$3,$4,$5,$6::jsonb,$7,$8) r';
  const r=await call(manager(),sql,args);expect(r).toMatchObject({success:true,replay:false,operation_id:op,business_date:today});
  expect(await call(manager(),sql,args)).toEqual({...r,replay:true});
  expect(await call(manager(),sql,[...args.slice(0,5),JSON.stringify([{item_type:'product',item_id:product,destination_item_id:product,quantity:quantity+1,unit_cost:999}]),...args.slice(6)])).toMatchObject({success:false,error:'FISCAL_TRANSFER_REQUEST_OPERATION_CONFLICT'});
  return r.transfer_id!;
 };
 const approve=(id:string,actor=manager())=>call(actor,'SELECT public.approve_warehouse_transfer($1) r',[id]);
 const expected=(id:string)=>q('SELECT id,raw_material_id,destination_raw_material_id,product_id,quantity::float8 AS quantity FROM public.warehouse_transfer_items WHERE transfer_id=$1 ORDER BY id',[id]);
 const preview=(id:string,items:unknown)=>call(manager(),'SELECT public.approve_previewed_warehouse_transfer($1,$2::jsonb) r',[id,JSON.stringify(items)]);
 const revision=async(branch=ids.branchA)=>Number((await q('SELECT evidence_revision FROM private.fiscal_period_registry WHERE branch_id=$1',[branch]))[0].evidence_revision);
 const balances=async()=>q('SELECT warehouse_id,quantity::float8 AS qty FROM public.inventory WHERE product_id=$1 ORDER BY warehouse_id',[product]);
 const state=async()=> (await q(`SELECT
 (SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY id)::text) FROM public.warehouse_transfers t WHERE branch_id=$1) transfers,
 (SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY i.id)::text) FROM public.warehouse_transfer_items i JOIN public.warehouse_transfers t ON t.id=i.transfer_id WHERE t.branch_id=$1) items,
 (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY id)::text) FROM public.inventory_ledger l WHERE branch_id=$1) ledger,
 (SELECT md5(jsonb_agg(to_jsonb(b) ORDER BY id)::text) FROM public.inventory_batches b WHERE branch_id=$1) batches,
 (SELECT md5(jsonb_agg(to_jsonb(c) ORDER BY id)::text) FROM public.daily_closes c WHERE branch_id=$1) saved,
 (SELECT md5(jsonb_agg(to_jsonb(j) ORDER BY id)::text) FROM public.journal_entries j WHERE branch_id=$1) journals`,[ids.branchA]))[0];
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');await db.query("SET LOCAL TIME ZONE 'Africa/Cairo'");
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA]))[0].organization_id;
  otherOrg=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchB]))[0].organization_id;
  secondWh=(await q("INSERT INTO public.warehouses(name,branch_id,is_active,is_default) VALUES('QA destination',$1,true,false) RETURNING id",[ids.branchA]))[0].id;
  await q("UPDATE public.warehouses SET is_default=(id=$1::uuid) WHERE branch_id=$2",[ids.whA,ids.branchA]);
  await q("UPDATE public.roles SET permissions=permissions||'[\"inventory.transfer.create\",\"inventory.transfer.approve\"]'::jsonb WHERE role IN ('branch_manager','cashier')");
  await q("UPDATE public.roles SET permissions=permissions-'inventory.transfer.approve' WHERE role='production_manager'");
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='owner'",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','inventory.view','inventory.ledger.view','warehouses.view','reports.costing'])]);
  await q("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,'QA transfer product',$2,5,10,true)",[product,ids.branchA]);
  await q("INSERT INTO public.product_units(product_id,unit_name,conversion_factor,sale_price,cost_price,is_base) SELECT $1,'piece',1,10,5,true WHERE NOT EXISTS(SELECT 1 FROM public.product_units WHERE product_id=$1 AND is_base)",[product]);
  await q("INSERT INTO public.inventory(product_id,warehouse_id,branch_id,quantity) VALUES($1,$2,$3,5)",[product,ids.whA,ids.branchA]);
  await q("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,source_type) VALUES($1,$2,$3,'QA-WH-P',5,5,'opening')",[product,ids.whA,ids.branchA]);
  await q("INSERT INTO public.inventory(product_id,warehouse_id,branch_id,quantity) VALUES($1,$2,$3,4)",[product,secondWh,ids.branchA]);
  await q("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,source_type) VALUES($1,$2,$3,'QA-WH-DEST',4,5,'opening')",[product,secondWh,ids.branchA]);
  await q("UPDATE public.inventory_batches SET created_at=$2 WHERE product_id=$1 AND batch_number IN('QA-WH-P','QA-WH-DEST')",[product,oldStamp]);
  await q("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time','00:00','00:00') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[ids.branchA]);
  today=(await q('SELECT private.current_fixed_business_date($1,now())::text AS work_date',[ids.branchA]))[0].work_date;
  await q("INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,$2::date::timestamp AT TIME ZONE 'Africa/Cairo') ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at",[ids.branchA,today]);
  await q("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0),($4,$5,$3,0)",[ids.branchA,org,oldDate,ids.branchB,otherOrg]);
  expect((await q('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text AS work_date',[org,ids.branchA]))[0].work_date).toBe(today);
 });
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('old request unchanged inert, frozen old denied, native preview one transfer with exact cost and rollback on proof failure',async ctx=>{
  if(!available)return ctx.skip();
  expect((await q('SELECT private.fiscal_product_transfer_ready($1) ready',[org]))[0].ready).toBe(false);
  const old=await create(2);await q('UPDATE public.warehouse_transfers SET created_at=$2 WHERE id=$1',[old,oldStamp]);
  const baseline=await state();await db.query('SAVEPOINT prior_transfer');
  try{expect(await approve(old)).toMatchObject({success:true});expect(await balances()).toHaveLength(2);}
  finally{await db.query('ROLLBACK TO SAVEPOINT prior_transfer');await db.query('RELEASE SAVEPOINT prior_transfer');}
  expect(await state()).toEqual(baseline);expect(await balances()).toEqual(expect.arrayContaining([{warehouse_id:ids.whA,qty:5},{warehouse_id:secondWh,qty:4}]));
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_product_transfer_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  const request=randomUUID(),capture=randomUUID(),receipt=randomUUID();
  const through=(await q('SELECT ($1::date-1)::text d',[today]))[0].d;
  const bounds=(await q("SELECT ($2::date::timestamp AT TIME ZONE 'Africa/Cairo') start,private.business_day_fixed_cutoff($1,$2) cutoff",[ids.branchA,through]))[0];
  const oldClose=(await q("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,$2,'closed',$3,$3,$4) RETURNING id",[ids.branchA,through,bounds.cutoff,{success:true,window_start:bounds.start,window_end:bounds.cutoff,cash_after_outflows:0}]))[0].id;
  const oldDigest=(await q('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d;
  const boundary={[ids.branchA]:{daily_close_id:oldClose,digest:oldDigest,window_start:bounds.start,window_end:bounds.cutoff,confirmed_new_start:today}};
  await q("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[capture,org,request,ids.users.owner,through,{[ids.branchA]:0},boundary]);
  await q("INSERT INTO private.fiscal_prospective_receipt(id,organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}','{}')",[receipt,org,capture,request,ids.users.owner,through,{[ids.branchA]:0},boundary]);
  async function proj(actor=ids.users.owner,branch=ids.branchA,from=ids.whA,to=secondWh){
   await q("SELECT set_config('app.user_id',$1,true)",[actor]);
   const result=(await q('SELECT private.fiscal_prospective_product_transfer_projection($1,$2,$3,$4,$5) r',[org,branch,product,from,to]))[0].r;
   await q('RESET app.user_id');return result;
  }
  expect(await proj()).toMatchObject({success:false,error:'FISCAL_TRANSFER_OPENING_UNASSESSED'});
  expect(await proj(ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_TRANSFER_REPORT_ACCESS_REQUIRED'});
  expect(await proj(manager())).toMatchObject({success:false,error:'FISCAL_TRANSFER_REPORT_ACCESS_REQUIRED'});
  expect(await proj(ids.users.owner,ids.branchB)).toMatchObject({success:false,error:'FISCAL_TRANSFER_REPORT_ACCESS_REQUIRED'});
  expect(await proj(ids.users.owner,ids.branchA,ids.whA,ids.whB)).toMatchObject({success:false,error:'FISCAL_TRANSFER_REPORT_COORDINATE_UNVERIFIED'});
  await q(`INSERT INTO private.fiscal_prospective_product_transfer_opening_evidence(receipt_id,branch_id,product_id,base_unit_id,from_warehouse_id,to_warehouse_id,from_lot_id,to_lot_id,from_lot_at_cutoff,to_lot_at_cutoff,base_unit_at_cutoff)
   SELECT $1,s.branch_id,s.product_id,u.id,s.warehouse_id,d.warehouse_id,s.id,d.id,to_jsonb(s),to_jsonb(d),to_jsonb(u)
   FROM public.inventory_batches s JOIN public.inventory_batches d ON d.product_id=s.product_id AND d.branch_id=s.branch_id
   JOIN public.product_units u ON u.product_id=s.product_id AND u.is_base
   WHERE s.branch_id=$2 AND s.product_id=$3 AND s.warehouse_id=$4 AND d.warehouse_id=$5 AND s.batch_number='QA-WH-P' AND d.batch_number='QA-WH-DEST'`,[receipt,ids.branchA,product,ids.whA,secondWh]);
  const opening=await proj();
  expect(opening,JSON.stringify(opening)).toMatchObject({success:true,ready:false,historically_certified:false,selected_pair_only:true,opening_mode:'carried_known',from_opening_quantity:5,from_opening_value:25,to_opening_quantity:4,to_opening_value:20,transfer_quantity:0,transfer_value:0,from_ending_quantity:5,to_ending_quantity:4,operational_from_quantity:5,operational_to_quantity:4,old_boundary_digest:oldDigest,journal_expected:false});
  await db.query('SAVEPOINT immutable_opening');
  try{await expect(q("UPDATE private.fiscal_prospective_product_transfer_opening_evidence SET from_lot_at_cutoff='{}' WHERE receipt_id=$1",[receipt])).rejects.toThrow();}
  finally{await db.query('ROLLBACK TO SAVEPOINT immutable_opening');await db.query('RELEASE SAVEPOINT immutable_opening');}
  expect(await proj()).toEqual(opening);
  await db.query('SAVEPOINT workday_conflict');
  try{
   // The new direct settings fence refuses cutoff edits. A corrupted work-day state still must not be shown as valid.
   await q(`UPDATE public.business_day_state s SET business_date=$2,started_at=($2::date+(SELECT business_day_start FROM public.branch_settings WHERE branch_id=$1)) AT TIME ZONE 'Africa/Cairo' WHERE s.branch_id=$1`,[ids.branchA,through]);
   expect(await proj()).toMatchObject({success:false,error:'FISCAL_TRANSFER_REPORT_DATE_CONFLICT'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT workday_conflict');await db.query('RELEASE SAVEPOINT workday_conflict');}
  expect(await proj()).toEqual(opening);
  const frozen=await state();
  expect(await approve(old,ids.users.production_manager)).toMatchObject({success:false,error:'NOT_ALLOWED'});
  expect(await approve(old,ids.users.cashier_b)).toMatchObject({success:false,error:'TRANSFER_NOT_FOUND'});
  expect(await approve(old)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_TRANSFER_REQUEST_DATE_UNKNOWN'});
  expect(await preview(old,await expected(old))).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_TRANSFER_REQUEST_DATE_UNKNOWN'});
  expect(await state()).toEqual(frozen);expect(await revision()).toBe(0);
  const legacyBlocked=await call(manager(),"SELECT public.create_warehouse_transfer($1,$2,$3,$4::jsonb,'QA transfer',NULL) r",[ids.whA,secondWh,ids.branchA,JSON.stringify([{item_type:'product',item_id:product,destination_item_id:product,quantity:2,unit_cost:999}])]);
  expect(legacyBlocked).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_UNBOUND_WRITER_AFTER_RECEIPT'});
  expect(await state()).toEqual(frozen);expect(await revision()).toBe(0);
  const id=await createBound(2),items=await expected(id);
  expect(await call(manager(),'SELECT public.reject_warehouse_transfer($1,NULL) r',[id])).toMatchObject({success:false,error:'FISCAL_UNBOUND_WRITER_AFTER_RECEIPT'});
  expect(await call(manager(),'SELECT public.revise_pending_warehouse_transfer($1,$2::jsonb,$3::jsonb) r',[id,JSON.stringify(items.map(x=>({id:x.id,quantity:x.quantity}))),JSON.stringify(items.map(x=>({id:x.id,quantity:x.quantity})))] )).toMatchObject({success:false,error:'FISCAL_UNBOUND_WRITER_AFTER_RECEIPT'});
  await db.query('SAVEPOINT request_tamper');try{
   await q("UPDATE public.warehouse_transfers SET notes='unbound QA edit' WHERE id=$1",[id]);
   expect(await preview(id,items)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_TRANSFER_REQUEST_SOURCE_CHANGED'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT request_tamper');await db.query('RELEASE SAVEPOINT request_tamper');}

  expect(await preview(id,items.map(x=>({...x,quantity:3})))).toMatchObject({success:false,error:'TRANSFER_ITEMS_CHANGED'});
  expect(await revision()).toBe(1);
  await db.query('SAVEPOINT native_unbound_transfer');
  try{
   await db.query("CREATE OR REPLACE FUNCTION private.fiscal_product_transfer_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT false $qa$");
   const beforeUnbound=await state();
   expect(await preview(id,items)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_UNBOUND_WRITER_AFTER_RECEIPT'});
   expect(await state()).toEqual(beforeUnbound);
   expect(await proj()).toEqual(opening);
   // Even a synthetic orphan ledger pair injected directly in this rollback
   // fixture must not masquerade as an admitted canonical transfer.
   await q("INSERT INTO public.inventory_ledger(branch_id,warehouse_id,product_id,quantity,unit_cost,total_cost,entry_type,reference_type,reference_id,reference_number) VALUES($1,$2,$3,-2,5,-10,'transfer','warehouse_transfer',$4,'QA-UNBOUND-PAIR'),($1,$5,$3,2,5,10,'transfer','warehouse_transfer',$4,'QA-UNBOUND-PAIR')",[ids.branchA,ids.whA,product,id,secondWh]);
   expect(await proj()).toMatchObject({success:false,error:'FISCAL_TRANSFER_REPORT_SOURCE_UNVERIFIED'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT native_unbound_transfer');await db.query('RELEASE SAVEPOINT native_unbound_transfer');}
  expect(await proj()).toEqual(opening);
  expect(await preview(id,items)).toMatchObject({success:true});
  expect(await revision()).toBe(2);expect(await revision(ids.branchB)).toBe(0);
  expect(await balances()).toEqual(expect.arrayContaining([{warehouse_id:ids.whA,qty:3},{warehouse_id:secondWh,qty:6}]));
  const proof=(await q('SELECT effective_date::text AS work_date,quantity::float8 AS qty,recorded_cost::float8 AS cost,ledger_ids FROM private.fiscal_product_transfer_source WHERE transfer_id=$1',[id]))[0];
  expect(proof.work_date).toBe(today);expect(proof.qty).toBe(2);expect(proof.cost).toBe(10);expect(proof.ledger_ids).toHaveLength(2);
  const ledger=await q("SELECT warehouse_id,quantity::float8 AS qty,unit_cost::float8 AS cost FROM public.inventory_ledger WHERE reference_type='warehouse_transfer' AND reference_id=$1 ORDER BY quantity",[id]);
  expect(ledger).toEqual([{warehouse_id:ids.whA,qty:-2,cost:5},{warehouse_id:secondWh,qty:2,cost:5}]);
  const projected=await proj();
  expect(projected,JSON.stringify({projected,lots:await q("SELECT id,batch_number,quantity,unit_cost,source_type,source_id,warehouse_id FROM public.inventory_batches WHERE product_id=$1",[product]),ledger:await q("SELECT id,batch_number,quantity,unit_cost,reference_type,reference_id,before_qty,after_qty FROM public.inventory_ledger WHERE product_id=$1",[product])})).toMatchObject({success:true,ready:false,old_boundary_digest:oldDigest,old_origin_digest:opening.old_origin_digest,old_destination_digest:opening.old_destination_digest,from_opening_quantity:5,from_opening_value:25,to_opening_quantity:4,to_opening_value:20,transfer_quantity:2,transfer_value:10,from_ending_quantity:3,from_ending_value:15,to_ending_quantity:6,to_ending_value:30,operational_from_quantity:3,operational_to_quantity:6,branch_net_transfer_quantity:0,branch_net_transfer_value:0,journal_expected:false,transfer_id:id,ledger_ids:proof.ledger_ids,received_lot_id:expect.any(String)});
  expect(await approve(id)).toMatchObject({success:false,error:'INVALID_STATUS'});expect(await revision()).toBe(2);
  expect((await state()).saved).toBe(frozen.saved);expect((await state()).journals).toBe(frozen.journals);
  const fault=await createBound(1),beforeFault=await state(),qtyBefore=await balances();
  await db.query('SAVEPOINT proof_failure');
  try{
   await db.query("CREATE FUNCTION private.qa_product_transfer_fault() RETURNS trigger LANGUAGE plpgsql AS $qa$ BEGIN RAISE EXCEPTION 'QA_PRODUCT_TRANSFER_PROOF_FAILURE';END;$qa$; CREATE TRIGGER qa_product_transfer_fault BEFORE INSERT ON private.fiscal_product_transfer_source FOR EACH ROW EXECUTE FUNCTION private.qa_product_transfer_fault()");
   expect(await approve(fault)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_PRODUCT_TRANSFER_PROOF_FAILURE'});
   expect(await state()).toEqual(beforeFault);expect(await balances()).toEqual(qtyBefore);expect(await revision()).toBe(3);
  }finally{await db.query('ROLLBACK TO SAVEPOINT proof_failure');await db.query('RELEASE SAVEPOINT proof_failure');}
  expect(await proj()).toEqual(projected);
  expect(await approve(fault)).toMatchObject({success:true});expect(await revision()).toBe(4);
  expect(await proj()).toMatchObject({success:false,error:'FISCAL_TRANSFER_REPORT_MOVEMENT_UNSUPPORTED'});
  expect((await state()).saved).toBe(frozen.saved);expect((await state()).journals).toBe(frozen.journals);
 });
});
