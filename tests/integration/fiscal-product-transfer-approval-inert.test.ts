import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success?:boolean;error?:string;detail?:string;transfer_id?:string;status?:string};
describe.skipIf(!local)('Jonas actual disabled prospective product warehouse approval (rollback only)',()=>{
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
  await q("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,'QA transfer product',$2,5,10,true)",[product,ids.branchA]);
  await q("INSERT INTO public.product_units(product_id,unit_name,conversion_factor,sale_price,cost_price,is_base) SELECT $1,'piece',1,10,5,true WHERE NOT EXISTS(SELECT 1 FROM public.product_units WHERE product_id=$1 AND is_base)",[product]);
  await q("INSERT INTO public.inventory(product_id,warehouse_id,branch_id,quantity) VALUES($1,$2,$3,5)",[product,ids.whA,ids.branchA]);
  await q("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,source_type) VALUES($1,$2,$3,'QA-WH-P',5,5,'opening')",[product,ids.whA,ids.branchA]);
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
  expect(await state()).toEqual(baseline);expect(await balances()).toEqual([{warehouse_id:ids.whA,qty:5}]);
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_product_transfer_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  const request=randomUUID(),capture=randomUUID(),receipt=randomUUID(),boundary={[ids.branchA]:{window_end:'2026-09-02T01:00:00Z'}};
  await q("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[capture,org,request,manager(),oldDate,{[ids.branchA]:0},boundary]);
  await q("INSERT INTO private.fiscal_prospective_receipt(id,organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}','{}')",[receipt,org,capture,request,manager(),oldDate,{[ids.branchA]:0},boundary]);
  await q("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,$2,'closed',$3,$3,$4)",[ids.branchA,oldDate,'2026-09-02T01:00:00Z',{success:true,window_end:'2026-09-02T01:00:00Z',cash_after_outflows:0}]);
  const frozen=await state();
  expect(await approve(old,ids.users.production_manager)).toMatchObject({success:false,error:'NOT_ALLOWED'});
  expect(await approve(old,ids.users.cashier_b)).toMatchObject({success:false,error:'TRANSFER_NOT_FOUND'});
  expect(await approve(old)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_TRANSFER_REQUEST_DATE_UNKNOWN'});
  expect(await preview(old,await expected(old))).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_TRANSFER_REQUEST_DATE_UNKNOWN'});
  expect(await state()).toEqual(frozen);expect(await revision()).toBe(0);
  const id=await createBound(2),items=await expected(id);
  expect(await preview(id,items.map(x=>({...x,quantity:3})))).toMatchObject({success:false,error:'TRANSFER_ITEMS_CHANGED'});
  expect(await revision()).toBe(1);
  expect(await preview(id,items)).toMatchObject({success:true});
  expect(await revision()).toBe(2);expect(await revision(ids.branchB)).toBe(0);
  expect(await balances()).toEqual(expect.arrayContaining([{warehouse_id:ids.whA,qty:3},{warehouse_id:secondWh,qty:2}]));
  const proof=(await q('SELECT effective_date::text AS work_date,quantity::float8 AS qty,recorded_cost::float8 AS cost,ledger_ids FROM private.fiscal_product_transfer_source WHERE transfer_id=$1',[id]))[0];
  expect(proof.work_date).toBe(today);expect(proof.qty).toBe(2);expect(proof.cost).toBe(10);expect(proof.ledger_ids).toHaveLength(2);
  const ledger=await q("SELECT warehouse_id,quantity::float8 AS qty,unit_cost::float8 AS cost FROM public.inventory_ledger WHERE reference_type='warehouse_transfer' AND reference_id=$1 ORDER BY quantity",[id]);
  expect(ledger).toEqual([{warehouse_id:ids.whA,qty:-2,cost:5},{warehouse_id:secondWh,qty:2,cost:5}]);
  expect(await approve(id)).toMatchObject({success:false,error:'INVALID_STATUS'});expect(await revision()).toBe(2);
  expect((await state()).saved).toBe(frozen.saved);expect((await state()).journals).toBe(frozen.journals);
  const fault=await createBound(1),beforeFault=await state(),qtyBefore=await balances();
  await db.query('SAVEPOINT proof_failure');
  try{
   await db.query("CREATE FUNCTION private.qa_product_transfer_fault() RETURNS trigger LANGUAGE plpgsql AS $qa$ BEGIN RAISE EXCEPTION 'QA_PRODUCT_TRANSFER_PROOF_FAILURE';END;$qa$; CREATE TRIGGER qa_product_transfer_fault BEFORE INSERT ON private.fiscal_product_transfer_source FOR EACH ROW EXECUTE FUNCTION private.qa_product_transfer_fault()");
   expect(await approve(fault)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'QA_PRODUCT_TRANSFER_PROOF_FAILURE'});
   expect(await state()).toEqual(beforeFault);expect(await balances()).toEqual(qtyBefore);expect(await revision()).toBe(3);
  }finally{await db.query('ROLLBACK TO SAVEPOINT proof_failure');await db.query('RELEASE SAVEPOINT proof_failure');}
  expect(await approve(fault)).toMatchObject({success:true});expect(await revision()).toBe(4);
  expect((await state()).saved).toBe(frozen.saved);expect((await state()).journals).toBe(frozen.journals);
 });
});
