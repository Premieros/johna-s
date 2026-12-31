/** Private read-only future owner preparation observation; synthetic DB only. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('inactive prospective owner preparation observation',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',second='',capture='';
 const day='2026-12-31';
 async function observe(actor=ids.users.owner,cap:string|null=null,end=day){
  await db.query("SELECT set_config('app.user_id',$1,true)",[actor]);
  try{return (await db.query<{r:Record<string,unknown>}>('SELECT private.fiscal_observe_prospective_preparation($1,$2,$3) r',[org,end,cap])).rows[0].r;}
  finally{await db.query('RESET app.user_id');}
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].id;
  second=(await db.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES('QA second prospective branch',$1) RETURNING id",[org])).rows[0].id;
  await db.query(`INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end)
   VALUES($1,'fixed_time','08:00','03:00'),($2,'fixed_time','08:00','02:30') ON CONFLICT(branch_id) DO UPDATE
   SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end`,[ids.branchA,second]);
  await db.query("UPDATE public.roles SET permissions=(permissions-'pos.view'-'shifts.view')||$1::jsonb WHERE role='owner'",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'])]);
  for(const b of [ids.branchA,second])await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,evidence_revision) VALUES($1,$2,0)',[b,org]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('requires exact complete owner scope, exposes configured overnight server cutoff and unknown evidence without false readiness',async ctx=>{
  if(!available)return ctx.skip();
  expect(await observe(ids.users.super_admin)).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect(await observe()).toEqual({success:false,error:'FISCAL_SCOPE_UNKNOWN'});
  await db.query('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[ids.users.owner,second]);
  const o=await observe();
  expect(o).toMatchObject({success:true,ready:false,confirmation:'disabled',old_period_changed:false,operational_holdings_changed:false,
   branches:{[ids.branchA]:{configuration_provenance:'current_configuration_only',opening_assessments:{
    cash:{status:'not_assessed',historical_amount:null,source_reference:null}},current_open_shift_observed:null,current_open_order_observed:null},
    [second]:{configuration_provenance:'current_configuration_only',captured_boundary_matches:false}}});
  const b=o.branches as Record<string,{current_configured_cutoff:string}>;
  expect(new Date(b[ids.branchA].current_configured_cutoff).toISOString()).toBe('2027-01-01T01:00:00.000Z');
  expect(new Date(b[second].current_configured_cutoff).toISOString()).toBe('2027-01-01T00:30:00.000Z');
  await db.query("UPDATE public.roles SET permissions=permissions||'[\"pos.view\",\"shifts.view\"]'::jsonb WHERE role='owner'");
  expect(await observe()).toMatchObject({branches:{[ids.branchA]:{current_open_shift_observed:true,current_open_order_observed:true}}});
  expect((await db.query("SELECT has_function_privilege('authenticated','private.fiscal_observe_prospective_preparation(uuid,date,uuid)','EXECUTE') a,has_function_privilege('service_role','private.fiscal_observe_prospective_preparation(uuid,date,uuid)','EXECUTE') s")).rows[0]).toEqual({a:false,s:false});
 });
 it('separates exact synthetic captured-boundary/assessment evidence from missing and still refuses activation',async ctx=>{
  if(!available)return ctx.skip();
  const end='2025-12-31';capture=randomUUID();
  const boundaries:Record<string,unknown>={};const saved:Record<string,string>={};
  for(const b of [ids.branchA,second]){
   const facts=(await db.query<{config:unknown;cutoff:Date;ws:Date}>(`SELECT jsonb_build_object('mode',business_day_mode,'start',business_day_start,'end',business_day_end) config,
    private.business_day_fixed_cutoff($1,$2) cutoff,($2::date+business_day_start) AT TIME ZONE 'Africa/Cairo' ws
    FROM public.branch_settings WHERE branch_id=$1`,[b,end])).rows[0];
   boundaries[b]={config:facts.config,cutoff_at:facts.cutoff.toISOString(),observed_state_start:facts.ws.toISOString()};
   saved[b]=(await db.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
    VALUES($1,$2,'closed',$3,$3,jsonb_build_object('business_day_mode','fixed_time','window_start',$4::timestamptz,'window_end',$3::timestamptz)) RETURNING id`,[b,end,facts.cutoff,facts.ws])).rows[0].id;
  }
  await db.query(`INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries,captured_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,'2025-12-31T08:00:00Z')`,[capture,org,randomUUID(),ids.users.owner,end,{[ids.branchA]:0,[second]:0},boundaries]);
  await db.query(`INSERT INTO private.fiscal_prospective_opening_evidence(capture_id,branch_id,category,evidence_revision,historical_amount,source_reference)
    VALUES($1,$2,'cash',0,125.50,'QA independently known'),($1,$2,'card',0,NULL,NULL)`,[capture,ids.branchA]);
  const old=(await db.query('SELECT id,md5(to_jsonb(c)::text) digest FROM public.daily_closes c WHERE id=ANY($1::uuid[]) ORDER BY id',[Object.values(saved)])).rows;
  expect(await observe(ids.users.owner,randomUUID(),end)).toEqual({success:false,error:'FISCAL_CAPTURE_UNKNOWN'});
  expect(await observe(ids.users.owner,capture,end)).toMatchObject({success:true,ready:false,confirmation:'disabled',historically_certified:false,
   branches:{[ids.branchA]:{configuration_provenance:'captured_live_configuration',captured_boundary_matches:true,final_close_id:saved[ids.branchA],
    opening_assessments:{cash:{status:'assessed_known',historical_amount:125.5,source_reference:'QA independently known'},
      card:{status:'assessed_missing',historical_amount:null,source_reference:null},
      bank:{status:'not_assessed',historical_amount:null,source_reference:null}}},
    [second]:{captured_boundary_matches:true,final_close_id:saved[second]}}});
  await db.query('UPDATE private.fiscal_period_registry SET evidence_revision=1 WHERE branch_id=$1',[ids.branchA]);
  expect(await observe(ids.users.owner,capture,end)).toMatchObject({branches:{[ids.branchA]:{opening_assessments:{cash:{status:'not_assessed',historical_amount:null}}}}});
  expect((await db.query('SELECT id,md5(to_jsonb(c)::text) digest FROM public.daily_closes c WHERE id=ANY($1::uuid[]) ORDER BY id',[Object.values(saved)])).rows).toEqual(old);
  expect((await db.query('SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1',[org])).rows[0].n).toBe(0);
  expect((await db.query('SELECT private.fiscal_prospective_ready($1) r',[org])).rows[0].r).toBe(false);
 });
});
