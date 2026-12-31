/** Native committed private preview/receipt status across two sessions.
 * Owned disposable CI DB, no live authorization, migration or customer data.
 */
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const originalUrl=getDbUrl();
let enabled=false;
try{enabled=process.env.GITHUB_ACTIONS==='true'&&process.env.CI==='true'&&['localhost','127.0.0.1','[::1]'].includes(new URL(originalUrl).hostname);}catch{/* hosted native only */}
type Result={success?:boolean;ready?:boolean;known?:boolean;committed?:boolean;error?:string;eligible?:boolean;execution_stage_enabled?:boolean;
 inventory_availability_verified?:boolean;source_fingerprint?:string;payload_fingerprint?:string;operation_id?:string;
 purchase_id?:string;journal_id?:string;ledger_ids?:string[];committed_revision?:number;result?:unknown;lines?:unknown[]};
describe.skipIf(!enabled)('inactive standalone return private preview/status committed proof',()=>{
 let control:pg.Client,a:pg.Client,b:pg.Client,observer:pg.Client,ids:RlsIds;let created=false,org='',purchase='',paidPurchase='',item='',raw='';
 const database='qa_return_status_'+randomUUID().replace(/-/g,'');
 async function actor(db:pg.Client,id:string,query:string,params:unknown[]=[]):Promise<Result>{
  await db.query('BEGIN');
  try{
   await db.query("SELECT set_config('app.user_id',$1,true)",[id]);
   const result=(await db.query<{r:Result}>(query,params)).rows[0].r;
   await db.query('COMMIT');return result;
  }catch(e){await db.query('ROLLBACK');throw e;}
 }
 async function state(){
  return (await observer.query(`SELECT
    (SELECT count(*)::int FROM private.fiscal_standalone_return_receipt) receipts,
    (SELECT evidence_revision::text FROM private.fiscal_period_registry WHERE branch_id=$1) revision,
    (SELECT md5(to_jsonb(p)::text) FROM public.purchases p WHERE id=$2) purchase,
    (SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY i.id)::text) FROM public.purchase_items i WHERE purchase_id=$2) items,
    (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.inventory_ledger l WHERE branch_id=$1) ledger`,[ids.branchA,purchase])).rows[0];
 }
 const items=(quantity:number)=>JSON.stringify([{purchase_item_id:item,quantity}]);
 async function preview(db:pg.Client,id:string,operation:string|null,quantity:number,expected:string|null=null){
  return actor(db,id,'SELECT private.fiscal_standalone_return_preview($1,$2,$3::jsonb,$4,$5) r',[operation,purchase,items(quantity),'QA status',expected]);
 }
 async function status(db:pg.Client,id:string,operation:string,payload:string,p=purchase){
  return actor(db,id,'SELECT private.fiscal_standalone_return_receipt_status($1,$2,$3) r',[operation,p,payload]);
 }
 beforeAll(async()=>{
  if(!/^qa_return_status_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
  control=openDb(originalUrl);await control.connect();await control.query('CREATE DATABASE "'+database+'"');created=true;
  const url=new URL(originalUrl);url.pathname='/'+database;const dbUrl=url.toString();
  const migrate=(args:string[])=>execFileSync(process.execPath,['scripts/db/apply-migration.js',...args],{env:{...process.env,SUPABASE_DB_URL:dbUrl},encoding:'utf8',maxBuffer:20*1024*1024});
  migrate(['--file','supabase/ci/stub_auth.sql']);migrate(['--dir','supabase/migrations']);
  for(const path of ['supabase/ci/disable_subscription_guard.sql','supabase/ci/seed_raw_material_branch.sql','supabase/ci/permission_first_role_fixture.sql'])migrate(['--file',path]);
  a=openDb(dbUrl);b=openDb(dbUrl);observer=openDb(dbUrl);for(const db of [a,b,observer])await db.connect();
  await observer.query('BEGIN');ids=await seedRlsFixture(observer);expect(await canImpersonate(observer)).toBe(true);
  org=(await observer.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  await observer.query("UPDATE public.roles SET permissions=permissions||'[\"purchases.manage\",\"purchases.view\"]'::jsonb WHERE role='branch_manager'");
  const unit=randomUUID(),paidRaw=randomUUID();raw=randomUUID();
  await observer.query("INSERT INTO public.units(id,code,name,symbol,is_active) VALUES($1,$2,'QA Gram','جم',true)",[unit,'QA-'+unit]);
  await observer.query("INSERT INTO public.raw_materials(id,code,name,unit_id,min_stock,default_cost,is_active,branch_id) VALUES($1,$2,'QA return status raw',$3,0,0,true,$4),($5,$6,'QA paid source raw',$3,0,0,true,$4)",[raw,'QA-'+raw,unit,ids.branchA,paidRaw,'QA-'+paidRaw]);
  const date=(await observer.query<{calendar:string;cairo:string}>("SELECT CURRENT_DATE::text calendar,(now() AT TIME ZONE 'Africa/Cairo')::date::text cairo")).rows[0];
  const start=date.calendar===date.cairo?'00:00':'23:59:59.999999';
  await observer.query("UPDATE public.branch_settings SET business_day_mode='fixed_time',business_day_start=$2::time,business_day_end='23:59:59' WHERE branch_id=$1",[ids.branchA,start]);
  const day=(await observer.query<{d:string}>('SELECT private.current_fixed_business_date($1,now())::text d',[ids.branchA])).rows[0].d;expect(day).toBe(date.calendar);
  await observer.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,($2::date::timestamp+$3::time) AT TIME ZONE 'Africa/Cairo')
     ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[ids.branchA,day,start]);
  expect((await observer.query<{d:string}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[org,ids.branchA])).rows[0].d).toBe(day);
  await observer.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0)',[ids.branchA,org,day]);
  // Seeded supplier has actual managed credit; canonical purchase applies it
  // automatically. Keep that genuine paid source as a negative fixture only.
  const paid=await runAsPersist(observer,ids.users.super_admin,
    "SELECT public.process_purchase($1,$2,$3,$4,100,0,0,100,0,'credit','completed',NULL,$5::jsonb) r",
    ['QA-PAID-'+randomUUID(),ids.suppA,ids.branchA,ids.whA,JSON.stringify([{raw_material_id:paidRaw,unit_name:'kg',quantity:1,unit_cost:100}])]);
  expect(paid.error).toBeUndefined();const paidR=paid.rows[0].r as {success:boolean;purchase_id:string};expect(paidR).toMatchObject({success:true});
  paidPurchase=paidR.purchase_id;
  expect(Number((await observer.query<{paid_amount:string}>('SELECT paid_amount FROM public.purchases WHERE id=$1',[paidPurchase])).rows[0].paid_amount)).toBe(10);
  // Independent supplier without prior credit; no paid mirror is overwritten.
  const freshSupplier=randomUUID();
  await observer.query("INSERT INTO public.suppliers(id,name,branch_id) VALUES($1,'QA unpaid supplier',$2)",[freshSupplier,ids.branchA]);
  const number='QA-PREVIEW-'+randomUUID();
  const createdPurchase=await runAsPersist(observer,ids.users.super_admin,
    "SELECT public.process_purchase($1,$2,$3,$4,100,0,0,100,0,'credit','completed',NULL,$5::jsonb) r",
    [number,freshSupplier,ids.branchA,ids.whA,JSON.stringify([{raw_material_id:raw,unit_name:'kg',quantity:1,unit_cost:100}])]);
  expect(createdPurchase.error).toBeUndefined();const pr=createdPurchase.rows[0].r as {success:boolean;purchase_id:string};
  expect(pr).toMatchObject({success:true});purchase=pr.purchase_id;
  expect(Number((await observer.query<{paid_amount:string}>('SELECT paid_amount FROM public.purchases WHERE id=$1',[purchase])).rows[0].paid_amount)).toBe(0);
  item=(await observer.query<{id:string}>('SELECT id FROM public.purchase_items WHERE purchase_id=$1',[purchase])).rows[0].id;
  await observer.query('COMMIT');
 },180000);
 afterAll(async()=>{
  for(const db of [a,b,observer])if(db){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});}
  if(control){if(created)await control.query('DROP DATABASE "'+database+'" WITH (FORCE)');await control.end();}
 },30000);
 it('private authoritative lines and payload fingerprint read-only; actual committed receipt recovered by same actor in another session only',async()=>{
  const actorId=ids.users.branch_manager,key=randomUUID(),otherKey=randomUUID(),before=await state();
  for(const signature of ['private.fiscal_standalone_return_eligible(uuid)','private.fiscal_standalone_return_preview(uuid,uuid,jsonb,text,text)',
    'private.fiscal_standalone_return_receipt_status(uuid,uuid,text)','private.fiscal_standalone_return_fingerprint(uuid,uuid,uuid,uuid,uuid,jsonb)']){
   expect((await observer.query("SELECT has_function_privilege('authenticated',$1,'EXECUTE') auth,has_function_privilege('anon',$1,'EXECUTE') anon,has_function_privilege('service_role',$1,'EXECUTE') service",[signature])).rows[0]).toEqual({auth:false,anon:false,service:false});
  }
  const eligible=await actor(a,actorId,'SELECT private.fiscal_standalone_return_eligible($1) r',[purchase]);
  const scopeDiagnostic=await actor(a,actorId,"SELECT jsonb_build_object('actor',auth.uid() IS NOT NULL,'permitted',public.can_permission('purchases.manage'),'branch',public.user_may_access_branch($1)) r",[ids.branchA]);
  const sourceDiagnostic=(await observer.query(`SELECT p.status,p.payment_method,p.paid_amount,p.tax_amount,p.discount_amount,p.total,
    w.is_active warehouse_active,(s.branch_id=p.branch_id) supplier_scope,i.unit_name,i.quantity,i.returned_quantity,
    (m.branch_id=p.branch_id) raw_scope,private.fiscal_stage_current_fixed_date($1,$2)::text work_date,
    CURRENT_DATE::text calendar,(SELECT count(*)::int FROM public.journal_entries j WHERE j.branch_id=p.branch_id AND j.reference_type='purchase' AND j.reference_id=p.id) journals
    FROM public.purchases p JOIN public.purchase_items i ON i.purchase_id=p.id LEFT JOIN public.warehouses w ON w.id=p.warehouse_id
    LEFT JOIN public.suppliers s ON s.id=p.supplier_id LEFT JOIN public.raw_materials m ON m.id=i.raw_material_id WHERE p.id=$3`,[org,ids.branchA,purchase])).rows[0];
  expect(eligible.success,JSON.stringify({eligible,scopeDiagnostic,sourceDiagnostic})).toBe(true);
  expect(eligible).toMatchObject({success:true,eligible:true,ready:false,execution_stage_enabled:false,inventory_availability_verified:false,
    lines:[{purchase_item_id:item,raw_material_id:raw,quantity:1,returned_quantity:0,remaining_quantity:1}]});
  expect(await actor(a,actorId,'SELECT private.fiscal_standalone_return_eligible($1) r',[paidPurchase])).toMatchObject({success:false,error:'FISCAL_RETURN_SOURCE_UNSUPPORTED'});
  expect(await actor(a,actorId,'SELECT private.fiscal_standalone_return_eligible($1) r',[ids.purchB])).toMatchObject({success:false,error:'FISCAL_RETURN_SOURCE_UNVERIFIED'});
  expect(await actor(a,ids.users.cashier_b,'SELECT private.fiscal_standalone_return_eligible($1) r',[purchase])).toMatchObject({success:false,error:'FISCAL_RETURN_SOURCE_UNVERIFIED'});
  expect(await preview(a,actorId,null,.25)).toMatchObject({success:false,error:'FISCAL_RETURN_OPERATION_ID_REQUIRED'});
  expect(await preview(a,actorId,key,2)).toMatchObject({success:false,error:'FISCAL_RETURN_LINES_STALE'});
  const p=await preview(a,actorId,key,.25);
  expect(p).toMatchObject({success:true,ready:false,operation_id:key});expect(p.payload_fingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(p.source_fingerprint).toBe(eligible.source_fingerprint);
  expect(await preview(b,actorId,key,.25,p.source_fingerprint)).toEqual(p);
  expect((await preview(b,actorId,otherKey,.25)).payload_fingerprint).not.toBe(p.payload_fingerprint);
  const unknown={success:false,known:false,ready:false,error:'FISCAL_RETURN_RECEIPT_UNVERIFIED'};
  expect(await status(b,actorId,key,p.payload_fingerprint!)).toEqual(unknown);
  expect(await state()).toEqual(before);
  for(const fn of ['fiscal_stage_ready','fiscal_standalone_return_ready'])await observer.query("CREATE OR REPLACE FUNCTION private."+fn+"(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
  const committed=await actor(a,actorId,"SELECT private.fiscal_execute_standalone_return($1,$2,$3::jsonb,$4) r",[key,purchase,items(.25),'QA status']);
  expect(committed).toMatchObject({success:true,operation_id:key,committed_revision:1});
  // Separate connection after commit, same reauthenticated actor. Read-only
  // status still recovers exact immutable receipt when both stage flags off.
  for(const fn of ['fiscal_stage_ready','fiscal_standalone_return_ready'])await observer.query("CREATE OR REPLACE FUNCTION private."+fn+"(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$");
  const after=await state();
  const recovered=await status(b,actorId,key,p.payload_fingerprint!);
  expect(recovered).toMatchObject({success:true,known:true,committed:true,ready:false,operation_id:key,
    purchase_id:purchase,payload_fingerprint:p.payload_fingerprint,journal_id:committed.journal_id,
    ledger_ids:committed.ledger_ids,committed_revision:1,result:committed.result});
  expect(await status(b,ids.users.super_admin,key,p.payload_fingerprint!)).toEqual(unknown);
  expect(await status(b,actorId,key,'f'.repeat(64))).toEqual(unknown);
  expect(await status(b,actorId,key,p.payload_fingerprint!,ids.purchB)).toEqual(unknown);
  expect(await status(b,actorId,otherKey,p.payload_fingerprint!)).toEqual(unknown);
  expect(await preview(b,actorId,key,.25)).toMatchObject({success:false,error:'FISCAL_RETURN_OPERATION_STATUS_REQUIRED'});
  expect(await preview(b,actorId,otherKey,.25,p.source_fingerprint)).toMatchObject({success:false,error:'FISCAL_RETURN_PREVIEW_STALE'});
  const fresh=await preview(b,actorId,otherKey,.25);
  expect(fresh).toMatchObject({success:true,lines:[{purchase_item_id:item,remaining_quantity:.75,returned_quantity:.25}]});
  expect(fresh.source_fingerprint).not.toBe(p.source_fingerprint);
  expect(await state()).toEqual(after);
  await observer.query("UPDATE public.roles SET permissions=permissions-'purchases.manage' WHERE role='branch_manager'");
  expect(await status(b,actorId,key,p.payload_fingerprint!)).toEqual(unknown);
  expect(await state()).toEqual(after);
 },45000);
});