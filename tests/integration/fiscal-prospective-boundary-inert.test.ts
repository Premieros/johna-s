/** Prospective metadata tests on isolated native fixture; no real report or financial writes. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success:boolean;error?:string;capture_id?:string;receipt_id?:string;replay?:boolean};
describe.skipIf(!local)('inactive prospective owner cutoff and separate reporting opening',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',day='',cutoff:Date,start:Date,cap='',request='';
 const choices=()=>({[ids.branchA]:{
  cash:{mode:'carried_known',amount:100,reason:'QA carry observed opening'},
  bank:{mode:'owner_adjusted',amount:60,reason:'QA separate reporting adjustment'},
  card:{mode:'default_zero_unverified',amount:0,reason:'QA missing historical card holding'}
 }});
 const revisions=()=>({[ids.branchA]:1});
 async function as(actor:string,sql:string,args:unknown[]):Promise<Result>{
  await db.query("SELECT set_config('app.user_id',$1,true)",[actor]);
  try{return (await db.query<{r:Result}>(sql,args)).rows[0].r;}
  finally{await db.query('RESET app.user_id');}
 }
 async function capture(actor:string){
  return as(actor,'SELECT private.fiscal_capture_prospective_boundary($1,$2,$3) r',[org,day,request]);
 }
 async function confirm(c:Record<string,unknown>=choices(),actor=ids.users.owner){
  return as(actor,'SELECT private.fiscal_confirm_prospective_boundary($1,$2,$3,$4,$5) r',[org,cap,request,revisions(),c]);
 }
 async function receipts(){return (await db.query<{n:number}>('SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1',[org])).rows[0].n;}
 async function original(){
  const r=await db.query('SELECT jsonb_build_object(\'sales\',(SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM public.sales s WHERE branch_id=$1),\'purchases\',(SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM public.purchases p WHERE branch_id=$1),\'treasury\',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM public.treasury_accounts t WHERE branch_id=$1),\'raw\',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM public.raw_material_batches t WHERE branch_id=$1),\'closes\',(SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM public.daily_closes c WHERE branch_id=$1)) original',[ids.branchA]);
  return r.rows[0].original;
 }
 async function first(date:string,category:string){
  await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
  try{return (await db.query('SELECT private.fiscal_prospective_first_opening($1,$2,$3,$4) r',[org,ids.branchA,date,category])).rows[0].r;}
  finally{await db.query('RESET app.user_id');}
 }
 async function reject(sql:string,args:unknown[],pattern:RegExp){
  await db.query('SAVEPOINT prospective_reject');
  try{await expect(db.query(sql,args)).rejects.toThrow(pattern);}
  finally{await db.query('ROLLBACK TO SAVEPOINT prospective_reject');await db.query('RELEASE SAVEPOINT prospective_reject');}
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','branch_manager','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'])]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('captures before actual local cutoff, hard denies real close, then proves isolated synthetic receipt, provenance, immutable old data and first-day projection',async ctx=>{
  if(!available)return ctx.skip();
  // This synthetic fixture is deliberately staged with a real short future
  // cutoff. No clock override, no customer records. Other actual writer tests
  // separately exercise canonical day close; this metadata test constructs a
  // synthetic terminal saved report only after the real cutoff.
  await db.query("UPDATE public.branch_settings SET business_day_mode='fixed_time',business_day_start=(date_trunc('second',statement_timestamp()-interval '30 minutes') AT TIME ZONE 'Africa/Cairo')::time,business_day_end=(date_trunc('second',statement_timestamp()+interval '15 seconds') AT TIME ZONE 'Africa/Cairo')::time WHERE branch_id=$1",[ids.branchA]);
  day=(await db.query<{d:string}>('SELECT private.current_fixed_business_date($1,statement_timestamp())::text d',[ids.branchA])).rows[0].d;
  const bounds=(await db.query<{cutoff:Date;start:Date}>("SELECT private.business_day_fixed_cutoff($1,$2) cutoff,($2::date+(SELECT business_day_start FROM public.branch_settings WHERE branch_id=$1)) AT TIME ZONE 'Africa/Cairo' AS start",[ids.branchA,day])).rows[0];
  cutoff=bounds.cutoff;start=bounds.start;
  await db.query('INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,$3) ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at',[ids.branchA,day,start]);
  await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,evidence_revision) VALUES($1,$2,0)',[ids.branchA,org]);
  // Actual authenticated owner entry, separate rollback fixture for selected
  // date range. The saved originals remain untouched and no receipt is made.
  await db.query('SAVEPOINT selected_period_capture');
  try{
   const prior=(await db.query<{start:string;recorded:string}>('SELECT ($1::date-2)::text start,($1::date-2)::text recorded',[day])).rows[0];
   await db.query('UPDATE private.fiscal_period_registry SET first_period_start=$2 WHERE branch_id=$1',[ids.branchA,prior.start]);
   const source=(await db.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot)
    VALUES($1,$2,'closed',($2::date+time '22:01') AT TIME ZONE 'Africa/Cairo',($2::date+time '22:01') AT TIME ZONE 'Africa/Cairo',
     jsonb_build_object('success',true,'business_day_mode','fixed_time','window_start',$2::date::text||'T08:00:00+02:00','window_end',$2::date::text||'T22:00:00+02:00',
     'cash_after_outflows',0,'payment_methods','[]'::jsonb)) RETURNING id`,[ids.branchA,prior.recorded])).rows[0].id;
   const prepare='SELECT public.prepare_fiscal_period_capture($1,$2,$3,$4) r',args=[ids.branchA,prior.start,day,randomUUID()];
   expect((await runAs(db,ids.users.branch_manager,prepare,args)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
   expect((await runAs(db,ids.users.super_admin,prepare,args)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
   const prepared=(await runAsPersist(db,ids.users.owner,prepare,args)).rows[0]?.r as {capture_reference?:string}|undefined;
   expect(prepared,JSON.stringify(prepared)).toMatchObject({success:true,period_start:prior.start,through_date:day,pre_cutoff_capture:true,historically_certified:false,whole_holdings_assessed:false,ready:false,owner_confirmation_available:false,opening_applied:false,receipt_created:false,summary:{branches:1,expected_prior_days:2,pinned_prior_days:1,uncovered_prior_days:1,historical_nonoperation_certified:false}});
   expect(JSON.stringify(prepared)).not.toContain(source);
   expect(prepared?.capture_reference).toBeTruthy();
   expect((await runAs(db,ids.users.owner,prepare,args)).rows[0]?.r).toEqual(prepared);
   expect((await runAs(db,ids.users.owner,prepare,[ids.branchA,prior.start,day,randomUUID()])).rows[0]?.r).toEqual(prepared);
   const earlier=(await db.query<{d:string}>('SELECT ($1::date-3)::text d',[day])).rows[0].d;
   expect((await runAs(db,ids.users.owner,prepare,[ids.branchA,earlier,day,args[3]])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_PERIOD_SELECTION_CONFLICT'});
   expect((await runAs(db,ids.users.owner,'SELECT public.advance_fiscal_owner_period_source_plan($1,$2,$3,$4,$5) r',[ids.branchA,earlier,day,randomUUID(),1])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_PERIOD_SELECTION_MISMATCH'});
   const pin=(await db.query('SELECT daily_close_id,source_digest FROM private.fiscal_prospective_old_daily_close_pin WHERE capture_id=$1',[prepared?.capture_reference])).rows;
   expect(pin).toEqual([{daily_close_id:source,source_digest:expect.stringMatching(/^[0-9a-f]{32}$/)}]);
   expect(await receipts()).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT selected_period_capture');await db.query('RELEASE SAVEPOINT selected_period_capture');}
  request=randomUUID();
  expect(await capture(ids.users.branch_manager)).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  const captured=await capture(ids.users.owner);expect(captured).toMatchObject({success:true,ready:false,replay:false});cap=captured.capture_id!;
  expect(await capture(ids.users.owner)).toMatchObject({success:true,replay:true,capture_id:cap});
  expect(await confirm()).toMatchObject({success:false,error:'FISCAL_PROSPECTIVE_NOT_READY'});
  expect(await receipts()).toBe(0);
  expect((await db.query("SELECT has_function_privilege('authenticated','private.fiscal_confirm_prospective_boundary(uuid,uuid,uuid,jsonb,jsonb)','EXECUTE') a,has_function_privilege('service_role','private.fiscal_confirm_prospective_boundary(uuid,uuid,uuid,jsonb,jsonb)','EXECUTE') s,has_table_privilege('authenticated','private.fiscal_prospective_receipt','SELECT') t")).rows[0]).toEqual({a:false,s:false,t:false});
  await db.query('SAVEPOINT synthetic_prospective');
  try{
   await db.query("CREATE OR REPLACE FUNCTION private.fiscal_prospective_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
   // Explicit fixture revision stands in for a future complete writer fence.
   await db.query('UPDATE private.fiscal_period_registry SET evidence_revision=1 WHERE branch_id=$1',[ids.branchA]);
   expect(await confirm()).toMatchObject({success:false,error:'FISCAL_REAL_CUTOFF_REQUIRED'});
   await db.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp()))+0.2)::float8)',[cutoff]);
   expect(await confirm()).toMatchObject({success:false,error:'FISCAL_OPEN_WORK_OR_STATE_REQUIRED'});
   const next=(await db.query<{d:string}>('SELECT ($1::date+1)::text d',[day])).rows[0].d;
   await db.query('UPDATE public.business_day_state SET business_date=$2,started_at=$3 WHERE branch_id=$1',[ids.branchA,next,cutoff]);
   // Terminalize only the seeded fixture's open rows; not canonical operation proof.
   await db.query("UPDATE public.shifts SET status='closed',closed_at=statement_timestamp(),actual_amount=0,expected_amount=0 WHERE branch_id=$1",[ids.branchA]);
   await db.query("UPDATE public.orders SET status='cancelled' WHERE branch_id=$1 AND status IN ('open','held')",[ids.branchA]);
   expect(await confirm()).toMatchObject({success:false,error:'FISCAL_FINAL_CLOSE_REQUIRED'});
   await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot)
    VALUES($1,$2,'closed',statement_timestamp(),$3,jsonb_build_object('business_day_mode','fixed_time','window_start',$4::timestamptz,'window_end',$3::timestamptz,'cash_after_outflows',12,'sentinel','QA synthetic original'))`,[ids.branchA,day,cutoff,start]);
   const before=await original();
   expect(await confirm()).toMatchObject({success:false,error:'FISCAL_OPENING_ASSESSMENT_REQUIRED'});
   await db.query(`INSERT INTO private.fiscal_prospective_opening_evidence(capture_id,branch_id,category,evidence_revision,historical_amount,source_reference)
    VALUES($1,$2,'cash',1,100,'QA counted source'),($1,$2,'bank',1,50,'QA known report source'),($1,$2,'card',1,NULL,NULL)`,[cap,ids.branchA]);
   const wrong=choices();wrong[ids.branchA].cash={mode:'default_zero_unverified',amount:0,reason:'QA cannot erase known'};
   expect(await confirm(wrong)).toMatchObject({success:false,error:'FISCAL_OPENING_CHOICE_CONFLICT'});
   const fake=choices();fake[ids.branchA].card={mode:'carried_known',amount:0,reason:'QA missing not verified zero'};
   expect(await confirm(fake)).toMatchObject({success:false,error:'FISCAL_OPENING_CHOICE_CONFLICT'});
   expect(await confirm(choices(),ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
   await db.query('SAVEPOINT tentative');
   expect(await confirm()).toMatchObject({success:true,replay:false,historically_certified:false});
   expect(await receipts()).toBe(1);
   await db.query('ROLLBACK TO SAVEPOINT tentative');await db.query('RELEASE SAVEPOINT tentative');
   expect(await receipts()).toBe(0);expect(await original()).toEqual(before);
   const result=await confirm();expect(result).toMatchObject({success:true,replay:false,historically_certified:false});
   expect(await confirm()).toMatchObject({success:true,replay:true,receipt_id:result.receipt_id});
   expect(await receipts()).toBe(1);
   const stored=(await db.query('SELECT reporting_openings,final_boundaries FROM private.fiscal_prospective_receipt WHERE id=$1',[result.receipt_id])).rows[0];
   expect(stored.reporting_openings[ids.branchA]).toMatchObject({
    cash:{historical_amount:100,new_reporting_opening:100,mode:'carried_known',operational_balance_changed:false},
    bank:{historical_amount:50,new_reporting_opening:60,mode:'owner_adjusted',operational_balance_changed:false},
    card:{historical_amount:null,historical_source:null,new_reporting_opening:0,mode:'default_zero_unverified',operational_balance_changed:false}
   });
   expect(stored.final_boundaries[ids.branchA]).toMatchObject({daily_close_id:expect.any(String),digest:expect.any(String),confirmed_new_start:next});
   expect(await first(day,'card')).toBeNull();
   expect(await first(next,'card')).toMatchObject({historical_amount:null,new_reporting_opening:0,mode:'default_zero_unverified'});
   const future=(await db.query<{d:string}>('SELECT ($1::date+2)::text d',[day])).rows[0].d;
   expect(await first(future,'card')).toBeNull();
   await reject('SELECT private.fiscal_prospective_assert_open_date($1,$2,$3)',[org,ids.branchA,day],/FISCAL_PROSPECTIVE_PERIOD_FROZEN/);
   await db.query('SELECT private.fiscal_prospective_assert_open_date($1,$2,$3)',[org,ids.branchA,next]);
   await reject('DELETE FROM private.fiscal_prospective_receipt WHERE id=$1',[result.receipt_id],/FISCAL_EVIDENCE_IMMUTABLE/);
   expect((await db.query('SELECT sealed_through FROM private.fiscal_period_registry WHERE branch_id=$1',[ids.branchA])).rows[0].sealed_through).toBeNull();
   expect(await original()).toEqual(before);
  }finally{
   await db.query('ROLLBACK TO SAVEPOINT synthetic_prospective');await db.query('RELEASE SAVEPOINT synthetic_prospective');
  }
  expect((await db.query('SELECT private.fiscal_prospective_ready($1) r',[org])).rows[0].r).toBe(false);
  expect(await receipts()).toBe(0);
 },35000);
});
