import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getDbUrl,openDb } from './db';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success:boolean;error?:string;detail?:string;stock_count_id?:string;journal_entry_id?:string;status?:string;items_applied?:number};
describe.skipIf(!local)('published raw adjustment warehouse count handoff, current approved price',()=>{
 let db:pg.Client, date:string;
 const org=randomUUID(),branch=randomUUID(),warehouse=randomUUID(),otherWh=randomUUID(),raw=randomUUID(),unit=randomUUID(),admin=randomUUID(),manager=randomUUID();
 const role='qa_adjust_'+randomUUID().slice(0,8);
 const q=async<T=Record<string,unknown>>(sql:string,args:unknown[]=[]):Promise<T[]> => (await db.query(sql,args)).rows as T[];
 const asActor=async<T>(actor:string,run:()=>Promise<T>)=>{
  await q("SELECT set_config('app.user_id',$1,true)",[actor]);await db.query('SET LOCAL ROLE authenticated');
  try{return await run();}finally{await db.query('RESET ROLE').catch(()=>{});await db.query('RESET app.user_id').catch(()=>{});}
 };
 const action=async(name:'submit_stock_count'|'approve_stock_count'|'apply_stock_count',id:string)=>
  (await asActor(manager,()=>q<{r:Result}>(`SELECT public.${name}($1) r`,[id])))[0].r;
 const qty=async(wh:string)=>Number((await q<{n:string}>('SELECT quantity::text n FROM public.raw_material_warehouse_inventory WHERE branch_id=$1 AND raw_material_id=$2 AND warehouse_id=$3',[branch,raw,wh]))[0].n);
 const oldLedger=async()=> (await q<{h:string}>("SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY id)::text) h FROM public.inventory_ledger l WHERE branch_id=$1 AND reference_type='qa_opening'",[branch]))[0].h;
 const saved=async()=> (await q<{h:string}>("SELECT md5(jsonb_agg(to_jsonb(c) ORDER BY id)::text) h FROM public.daily_closes c WHERE branch_id=$1",[branch]))[0].h;
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');await db.query("SET LOCAL TIME ZONE 'Africa/Cairo'");
  await db.query('ALTER TABLE public.users DISABLE TRIGGER trg_users_role_guard');
  await q("INSERT INTO public.organizations(id,name,slug) VALUES($1::uuid,'QA raw adjustment org',$1::uuid::text)",[org]);
  await q("INSERT INTO public.branches(id,name,organization_id) VALUES($1,'QA raw adjustment branch',$2)",[branch,org]);
  await q("INSERT INTO public.warehouses(id,name,branch_id,is_active,is_default) VALUES($1,'QA selected WH',$3,true,true),($2,'QA untouched WH',$3,true,false)",[warehouse,otherWh,branch]);
  await q("INSERT INTO public.roles(role,name_ar,name_en,permissions,scope,is_active) VALUES($1,'QA count','QA count','[\"inventory.count.create\",\"inventory.count.approve\",\"inventory.count.apply\"]'::jsonb,'branch',true)",[role]);
  await q("INSERT INTO public.users(id,email,full_name,role,branch_id,is_active) VALUES($1,$2,'QA admin','super_admin',$3,true),($4,$5,'QA manager',$6,$3,true)",[admin,admin+'@example.test',branch,manager,manager+'@example.test',role]);
  await q("INSERT INTO public.organization_members(organization_id,user_id,membership_role,is_active) VALUES($1,$2,'owner',true),($1,$3,'member',true)",[org,admin,manager]);
  await db.query('ALTER TABLE public.users ENABLE TRIGGER trg_users_role_guard');
  await q("INSERT INTO public.measurement_units(id,code,name,symbol,is_active) VALUES($1,$2,'QA kilogram','kg',true)",[unit,'QA-'+unit]);
  await q("INSERT INTO public.raw_materials(id,code,name,branch_id,unit_id,default_cost,is_active) VALUES($1,$2,'QA flour',$3,$4,4,true)",[raw,'QA-'+raw,branch,unit]);
  // Opening lots have a different cost; the adjustment must use the approved pricing source.
  for(const [wh,n] of [[warehouse,8],[otherWh,3]] as const){
   const init=(await q<{r:Result}>("SELECT public._raw_add($1,$2,$3,$4,4,NULL,NULL,NULL,'adjustment','qa_opening',NULL,NULL,NULL) r",[raw,branch,wh,n]))[0].r;
   expect(init.success).toBe(true);
  }
  await q("SELECT public.ensure_chart_of_accounts($1)",[branch]);await q("SELECT public.seed_account_mappings($1)",[branch]);
  await q("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time','00:00','00:00') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[branch]);
  date=(await q<{d:string}>('SELECT CURRENT_DATE::text d'))[0].d;
  await q("INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,$2::date::timestamp AT TIME ZONE 'Africa/Cairo') ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at",[branch,date]);
  await q("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,'2026-09-01','closed','2026-09-02T01:00:00Z','2026-09-02T01:00:00Z',$2)",[branch,{success:true,window_end:'2026-09-02T01:00:00Z',cash_after_outflows:42}]);
  // Catalog creation itself records a price at clock_timestamp(). Record both later
  // approved prices via the existing explicit pricing action, not a backdated seed.
  for(const price of [6,7]) {
   const priced=(await asActor(admin,()=>q<{r:Result}>("SELECT public.set_raw_material_price($1,$2,$3,'synthetic authorized adjustment price') r",[raw,branch,price])))[0].r;
   expect(priced.success,JSON.stringify(priced)).toBe(true);
  }
  const latest=(await q<{unit_cost:string;price_source:string}>("SELECT unit_cost::text,price_source FROM private.stock_count_raw_price($1,ARRAY[$2]::uuid[],statement_timestamp())",[branch,raw]))[0];
  expect(Number(latest.unit_cost)).toBe(7);expect(latest.price_source).toBe('pricing');
 });
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});}});
 it('uses latest approval for both signed movements and never changes another warehouse or old documents',async()=>{
  const frozen=await saved(), opening=await oldLedger();
  expect(await qty(warehouse)).toBe(8);expect(await qty(otherWh)).toBe(3);
  expect((await q<{unit_id:string}>('SELECT unit_id::text FROM public.raw_materials WHERE id=$1 AND branch_id=$2',[raw,branch]))[0].unit_id).toBe(unit);
  for(const [before,target,delta] of [[8,10,2],[10,7,-3]] as const){
   const created=(await asActor(manager,()=>q<{r:Result}>("SELECT public.create_stock_count($1,$2,'partial','synthetic raw adjustment',$3::jsonb) r",[branch,warehouse,JSON.stringify([{raw_material_id:raw,counted_quantity:target}])])))[0].r;
   expect(created.success,JSON.stringify(created)).toBe(true);const id=created.stock_count_id!;
   expect(await qty(warehouse)).toBe(before);
   expect(await action('submit_stock_count',id)).toMatchObject({success:true});
   expect(await action('approve_stock_count',id)).toMatchObject({success:true});
   const applied=await action('apply_stock_count',id);expect(applied.success,JSON.stringify(applied)).toBe(true);
   expect(await qty(warehouse)).toBe(target);expect(await qty(otherWh)).toBe(3);
   const ledger=await q<{quantity:string;unit_cost:string;total_cost:string;branch_id:string;warehouse_id:string;raw_material_id:string;work_date:string;approved_cost_basis:string}>("SELECT quantity::text,unit_cost::text,total_cost::text,branch_id::text,warehouse_id::text,raw_material_id::text,(created_at AT TIME ZONE 'Africa/Cairo')::date::text AS work_date,approved_cost_basis FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=$1",[id]);
   expect(ledger.length).toBeGreaterThan(0);expect(ledger.reduce((s,l)=>s+Number(l.quantity),0)).toBe(delta);
   expect(ledger.reduce((s,l)=>s+Number(l.total_cost),0)).toBe(delta*7);
   expect(ledger.every(l=>Number(l.unit_cost)===7&&l.branch_id===branch&&l.warehouse_id===warehouse&&l.raw_material_id===raw&&l.work_date===date&&l.approved_cost_basis==='approved_last_known')).toBe(true);
   const gl=(await q<{count:string;work_date:string;debit:string;credit:string;inventory:string;variance:string}>("SELECT count(DISTINCT j.id)::text AS count,min(j.entry_date)::text AS work_date,sum(l.debit)::text AS debit,sum(l.credit)::text AS credit,sum(l.debit-l.credit) FILTER(WHERE a.semantic_key='inventory_rm')::text AS inventory,sum(l.debit-l.credit) FILTER(WHERE a.semantic_key='stock_variance')::text AS variance FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id LEFT JOIN public.account_mappings a ON a.branch_id=j.branch_id AND a.account_id=l.account_id AND a.semantic_key IN ('inventory_rm','stock_variance') WHERE j.branch_id=$1 AND j.reference_type='stock_count' AND j.reference_id=$2",[branch,id]))[0];
   expect(Number(gl.count)).toBe(1);expect(gl.work_date).toBe(date);expect(Number(gl.debit)).toBe(Math.abs(delta*7));expect(Number(gl.credit)).toBe(Math.abs(delta*7));expect(Number(gl.inventory)).toBe(delta*7);expect(Number(gl.variance)).toBe(-delta*7);
   expect(await action('apply_stock_count',id)).toMatchObject({success:false,error:'COUNT_NOT_APPROVED',status:'applied'});
   expect(await qty(warehouse)).toBe(target);
   expect(await oldLedger()).toBe(opening);expect(await saved()).toBe(frozen);
  }
 });
});
