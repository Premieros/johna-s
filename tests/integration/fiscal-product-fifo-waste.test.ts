import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {randomUUID} from 'node:crypto';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type R={success?:boolean;error?:string;ready?:boolean;replay?:boolean;business_date?:string;source_digest?:string|null;waste_id?:string;status?:string;recorded_value?:number;gl_posted?:boolean};
describe.skipIf(!local)('private prospective actual ready-product FIFO waste and retired direct-production fence',()=>{
 let db:pg.Client,ids:RlsIds,org='',day='',oldDay='',oldClose='',oldDigest='',available=false,category='';
 const a=randomUUID(),b=randomUUID(),otherWarehouse=randomUUID(),legacyUnit=randomUUID();
 async function q(sql:string,args:unknown[]=[]){return (await db.query(sql,args)).rows;}
 async function call(sql:string,args:unknown[],actor=ids.users.branch_manager):Promise<R>{const r=await runAsPersist(db,actor,sql,args);expect(r.error).toBeUndefined();return r.rows[0].r as R;}
 const state=(action:string,branch:string|null,waste:string|null,actor=ids.users.branch_manager)=>call('SELECT public.get_fiscal_product_waste_state($1,$2,$3) r',[action,branch,waste],actor);
 const execute=(id:string,action:string,origin:string,branch:string|null,waste:string|null,digest:string|null,payload:object,actor=ids.users.branch_manager,date=day)=>call('SELECT public.process_fiscal_product_waste_action($1,$2,$3,$4,$5,$6,$7,$8::jsonb) r',[id,action,origin,branch,waste,date,digest,JSON.stringify(payload)],actor);
 async function action(name:string,origin:string,branch:string|null,waste:string|null,payload:object,actor=ids.users.branch_manager){
  const preview=await state(name,branch,waste,actor);expect(preview,JSON.stringify(preview)).toMatchObject({success:true,ready:true,business_date:day});
  const id=randomUUID(),digest=preview.source_digest??null;const result=await execute(id,name,origin,branch,waste,digest,payload,actor);
  expect(result,name+': '+JSON.stringify(result)).toMatchObject({success:true,replay:false});
  expect(await execute(id,name,origin,branch,waste,digest,payload,actor)).toEqual({...result,replay:true});
  return result;
 }
 async function qty(product:string,warehouse=ids.whA){return Number((await q('SELECT quantity FROM public.inventory WHERE product_id=$1 AND branch_id=$2 AND warehouse_id=$3',[product,ids.branchA,warehouse]))[0].quantity);}
 async function rev(){return Number((await q('SELECT evidence_revision FROM private.fiscal_period_registry WHERE branch_id=$1',[ids.branchA]))[0].evidence_revision);}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');await db.query("SET LOCAL TIME ZONE 'Africa/Cairo'");ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA]))[0].organization_id;
  await q("UPDATE public.roles SET permissions=permissions||'[\"waste.create\",\"waste.approve\",\"production.manage\"]'::jsonb WHERE role='branch_manager'");
  await q("UPDATE public.roles SET permissions='[\"waste.create\"]'::jsonb WHERE role='cashier'");
  await q("UPDATE public.roles SET permissions=permissions||'[\"accounts.view\",\"reports.financial\",\"history.unlimited\",\"accounting.reconciliation.manage\",\"inventory.view\",\"inventory.ledger.view\",\"warehouses.view\",\"products.view\",\"waste.report\"]'::jsonb WHERE role='owner'");
  category=(await q("SELECT id FROM public.waste_categories WHERE is_active AND name_en='Finished Goods Waste'"))[0].id;
  await q("INSERT INTO public.warehouses(id,name,branch_id,is_active) VALUES($1,'QA other warehouse',$2,true)",[otherWarehouse,ids.branchA]);
  for(const product of [a,b]){
   await q("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active,product_type) VALUES($1,'QA waste ready',$2,99,120,true,'ready')",[product,ids.branchA]);
   await q("INSERT INTO public.inventory(product_id,warehouse_id,quantity,branch_id) VALUES($1,$2,4,$3)",[product,ids.whA,ids.branchA]);
   await q("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,quantity,unit_cost,expiry_date) VALUES($1,$2,$3,1,10,CURRENT_DATE+1),($1,$2,$3,3,10.01,CURRENT_DATE+2)",[product,ids.whA,ids.branchA]);
  }
  await q("INSERT INTO public.inventory(product_id,warehouse_id,quantity,branch_id) VALUES($1,$2,2,$3)",[a,otherWarehouse,ids.branchA]);
  await q("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,quantity,unit_cost,expiry_date) VALUES($1,$2,$3,2,22,CURRENT_DATE+3)",[a,otherWarehouse,ids.branchA]);
  await q("INSERT INTO public.inventory_units(id,code,name,unit_type,branch_id,is_active) VALUES($1,$2,'QA retired manufacture','manufactured',$3,true)",[legacyUnit,'QA-RET-'+legacyUnit,ids.branchA]);
  await q("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time','00:00','00:00') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[ids.branchA]);
  day=(await q('SELECT private.current_fixed_business_date($1,now())::text d',[ids.branchA]))[0].d;oldDay=(await q('SELECT ($1::date-1)::text d',[day]))[0].d;
  await q("INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,private.business_day_fixed_cutoff($1,$2::date-1)) ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at",[ids.branchA,day]);
  await q("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0)",[ids.branchA,org,oldDay]);
  oldClose=(await q("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,$2,'closed',private.business_day_fixed_cutoff($1,$2),private.business_day_fixed_cutoff($1,$2),jsonb_build_object('success',true,'business_day_mode','fixed_time','window_start',private.business_day_fixed_cutoff($1,$2::date-1),'window_end',private.business_day_fixed_cutoff($1,$2))) RETURNING id",[ids.branchA,oldDay]))[0].id;
  oldDigest=(await q('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d;
  const cap=randomUUID(),boundary={[ids.branchA]:{daily_close_id:oldClose,digest:oldDigest,window_end:(await q('SELECT private.business_day_fixed_cutoff($1,$2) d',[ids.branchA,oldDay]))[0].d,confirmed_new_start:day}};
  await q("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[cap,org,randomUUID(),ids.users.owner,oldDay,{[ids.branchA]:0},boundary]);
  await q("INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,'{}','{}')",[org,cap,randomUUID(),ids.users.owner,oldDay,{[ids.branchA]:0},boundary]);
 });
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('actual queue and direct FIFO waste, stale/unauthorized/rollback and no invented journal',async ctx=>{
  if(!available)return ctx.skip();
  expect((await q('SELECT private.fiscal_product_waste_sources_current() ok'))[0].ok).toBe(true);
  expect((await q('SELECT private.fiscal_product_waste_ready($1) ok',[org]))[0].ok).toBe(false);
  const payload=(product:string,quantity:number)=>({warehouse_id:ids.whA,product_id:product,inventory_unit_id:null,waste_category_id:category,waste_type:'damaged',quantity,estimate:99,reason:'QA exact waste'});
  expect(await state('create',ids.branchA,null)).toMatchObject({success:true,ready:false,error:'FISCAL_PRODUCT_WASTE_NOT_READY'});
  expect((await runAs(db,ids.users.cashier,"SELECT public.create_waste_entry($1,$2,'damaged',3,99,NULL,NULL,NULL,$3,$4,NULL)",[ids.branchA,category,a,ids.whA])).error).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
  expect((await runAs(db,ids.users.branch_manager,"SELECT public.produce_inventory_unit($1,1,$2,$3,NULL)",[legacyUnit,ids.whA,ids.branchA])).error).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
  expect((await q('SELECT count(*)::int n FROM public.inventory_unit_productions WHERE unit_id=$1',[legacyUnit]))[0].n).toBe(0);
  for(const name of ['fiscal_stage_ready','fiscal_product_waste_ready'])await q('CREATE OR REPLACE FUNCTION private.'+name+'(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$');
  expect(await execute(randomUUID(),'create','direct',ids.branchA,null,null,{...payload(a,3),inventory_unit_id:legacyUnit},ids.users.cashier)).toMatchObject({success:false,error:'FISCAL_PRODUCT_WASTE_SCOPE_UNSUPPORTED'});
  expect(await state('create',ids.branchB,null,ids.users.cashier)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
  const first=(await action('create','direct',ids.branchA,null,payload(a,3),ids.users.cashier)).waste_id!;
  expect(await qty(a)).toBe(4);
  expect(await state('approve',null,first,ids.users.cashier)).toMatchObject({success:false,error:'NOT_ALLOWED'});
  expect((await runAs(db,ids.users.branch_manager,"SELECT public.approve_waste($1,true,NULL)",[first])).error).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
  const approval=await action('approve','approval_queue',null,first,{reason:null});
  expect(approval).toMatchObject({status:'approved',recorded_value:30.02,gl_posted:false});
  expect(await qty(a)).toBe(1);expect(await qty(a,otherWarehouse)).toBe(2);
  expect((await q("SELECT quantity::float8 q,unit_cost::float8 cost,total_cost::float8 value FROM public.inventory_ledger WHERE reference_type='waste' AND reference_id=$1",[first]))[0]).toEqual({q:-3,cost:10.006667,value:-30.02});
  expect((await q("SELECT approved_total_cost::float8 value,total_cost::float8 estimate FROM public.waste_entries WHERE id=$1",[first]))[0]).toEqual({value:30.02,estimate:30.03});
  const rejected=(await action('create','direct',ids.branchA,null,payload(b,1),ids.users.cashier)).waste_id!;
  await action('reject','direct',null,rejected,{reason:'QA reject'});
  expect(await qty(b)).toBe(4);
  const direct=(await action('create','direct',ids.branchA,null,payload(b,1),ids.users.cashier)).waste_id!;
  const preview=await state('approve',null,direct),before=await rev();
  await db.query('SAVEPOINT qa_waste_proof_fail');try{
   await q("CREATE FUNCTION private.qa_waste_fail() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'QA_TEST_FAIL'; END $f$; CREATE TRIGGER qa_waste_fail BEFORE INSERT ON private.fiscal_product_waste_proof FOR EACH ROW EXECUTE FUNCTION private.qa_waste_fail()");
   expect(await execute(randomUUID(),'approve','direct',null,direct,preview.source_digest??null,{reason:null})).toMatchObject({success:false});
   expect(await qty(b)).toBe(4);expect(await rev()).toBe(before);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_waste_proof_fail');await db.query('RELEASE SAVEPOINT qa_waste_proof_fail');}
  expect(await action('approve','direct',null,direct,{reason:null})).toMatchObject({status:'approved',recorded_value:10,gl_posted:false});
  expect(await qty(b)).toBe(3);
  const aggregate=await runAsPersist(db,ids.users.owner,'SELECT * FROM public.get_waste_report($1,$2,$2)',[ids.branchA,day]);expect(aggregate.error).toBeUndefined();
  const cname=(await q('SELECT name FROM public.waste_categories WHERE id=$1',[category]))[0].name;
  expect(aggregate.rows.map(z=>[z.waste_category,z.waste_type,Number(z.total_quantity),Number(z.total_cost),Number(z.entry_count)])).toEqual([[cname,'finished_good',4,40.02,2]]);
  expect((await runAs(db,ids.users.owner,'SELECT * FROM public.get_waste_report($1,$2,$2)',[ids.branchA,oldDay])).error).toContain('FISCAL_WASTE_REPORT_DATE_RANGE_UNVERIFIED');
  expect((await runAs(db,ids.users.owner,'SELECT * FROM public.get_waste_report($1,$2,$3)',[ids.branchA,oldDay,day])).error).toContain('FISCAL_WASTE_REPORT_DATE_RANGE_UNVERIFIED');

  expect((await q("SELECT count(*)::int n FROM public.journal_entries WHERE reference_type='waste' AND reference_id=ANY($1::uuid[])",[[first,rejected,direct]]))[0].n).toBe(0);
  const report=await call("SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'inventory',NULL,'product',$3,$4) r",[ids.branchA,day,a,ids.whA],ids.users.owner);
  expect(report,JSON.stringify(report)).toMatchObject({success:true,full_quantity:null,full_value:null,recorded_product_waste_movement:{success:true,recorded_waste_available:true,recorded_waste_documents:1,recorded_quantity_removed:3,recorded_fifo_value:30.02,gl_posted:false,opening_assessed:false,full_balance:false}});
  await db.query('SAVEPOINT qa_waste_source_changed');try{
   await q("UPDATE public.inventory_ledger SET reference_number='QA-TAMPER' WHERE reference_type='waste' AND reference_id=$1",[first]);
   const changed=await call("SELECT public.get_fiscal_recorded_financial_archive($1,$2,$2,'inventory',NULL,'product',$3,$4) r",[ids.branchA,day,a,ids.whA],ids.users.owner);
   expect(changed).toMatchObject({success:true,recorded_product_waste_movement:{success:false,error:'FISCAL_PRODUCT_WASTE_REPORT_SOURCE_CHANGED'}});
   expect((await runAs(db,ids.users.owner,'SELECT * FROM public.get_waste_report($1,$2,$2)',[ids.branchA,day])).error).toContain('FISCAL_WASTE_REPORT_SOURCE_UNVERIFIED');
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_waste_source_changed');await db.query('RELEASE SAVEPOINT qa_waste_source_changed');}
  expect(await rev()).toBe(6);expect((await q('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d).toBe(oldDigest);
 });
});
