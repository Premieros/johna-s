/** Canonical private source reader; synthetic snapshots only, no seal/activation. */
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Source={id:string;business_date:string;digest:string;window_start:string;window_end:string;blocker:string|null};
type Branch={ready:boolean;candidate_start:string|null;revision:number;blockers:string[];missing_dates?:string[];invalid_dates?:string[];duplicate_dates?:string[];nonoperation_certified?:boolean;sources:Source[]};
type Result={success:boolean;ready?:boolean;observed_only?:boolean;error?:string;branches?:Record<string,Branch>};
describe.skipIf(!local)('inert private saved close evidence inspection',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',other='',branch2='',a1='',a2='',bad='';
 const first='2025-12-29',gap='2025-12-30',end='2025-12-31';
 async function inspect(actor:string,organization=org,period=end){
  await db.query("SELECT set_config('app.user_id',$1,true)",[actor]);
  try{return (await db.query<{result:Result}>('SELECT private.fiscal_inspect_saved_close_evidence($1,$2) result',[organization,period])).rows[0].result;}
  finally{await db.query('RESET app.user_id');}
 }
 async function source(branch:string,day:string,early=false){
  const times=(await db.query<{ws:Date;we:Date;saved:Date}>(`SELECT (($1::date::timestamp+interval '8 hours') AT TIME ZONE 'Africa/Cairo') ws,
   ((($1::date+1)::timestamp+interval '3 hours') AT TIME ZONE 'Africa/Cairo') we,
   CASE WHEN $2 THEN (($1::date::timestamp+interval '7 hours') AT TIME ZONE 'Africa/Cairo') ELSE ((($1::date+1)::timestamp+interval '3 hours') AT TIME ZONE 'Africa/Cairo') END saved`,[day,early])).rows[0];
  return (await db.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
    VALUES($1,$2,'closed',$3,$3,$4) RETURNING id`,[branch,day,times.saved,{success:true,business_day_mode:'fixed_time',
      window_start:times.ws.toISOString(),window_end:times.we.toISOString(),cash_after_outflows:0,payment_methods:[{method:'card',sales_total:0}]}])).rows[0].id;
 }
 async function records(){
  return (await db.query('SELECT id::text,md5(to_jsonb(c)::text) digest FROM public.daily_closes c WHERE branch_id=ANY($1::uuid[]) ORDER BY id',[[ids.branchA,branch2,ids.branchB]])).rows;
 }
 async function state(){
  return (await db.query(`SELECT (SELECT count(*)::int FROM private.fiscal_verified_branch_packet) packets,
    (SELECT count(*)::int FROM private.fiscal_close_proposal) proposals,
    (SELECT count(*)::int FROM private.fiscal_period_receipt) receipts,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY branch_id) FROM private.fiscal_period_registry r WHERE organization_id=$1) registry`,[org])).rows[0];
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].id;
  other=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchB])).rows[0].id;
  branch2=(await db.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES('QA fiscal evidence second branch',$1) RETURNING id",[org])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','branch_manager','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'])]);
  for(const b of [ids.branchA,branch2])await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,evidence_revision,first_period_start) VALUES($1,$2,0,$3)',[b,org,first]);
  a1=await source(ids.branchA,first);a2=await source(ids.branchA,end);bad=await source(branch2,end,true);
  await source(ids.branchB,end);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('private reader denies other actors/organizations and incomplete scope; no grant or activation',async ctx=>{
  if(!available)return ctx.skip();const before=await state();
  expect(await inspect(ids.users.super_admin)).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect(await inspect(ids.users.branch_manager)).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect(await inspect(ids.users.owner,other)).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect(await inspect(ids.users.owner)).toEqual({success:false,error:'FISCAL_SCOPE_UNKNOWN'});
  const acl=(await db.query("SELECT has_function_privilege('authenticated','private.fiscal_inspect_saved_close_evidence(uuid,date)','EXECUTE') auth,has_function_privilege('anon','private.fiscal_inspect_saved_close_evidence(uuid,date)','EXECUTE') anon,has_function_privilege('service_role','private.fiscal_inspect_saved_close_evidence(uuid,date)','EXECUTE') service")).rows[0];
  expect(acl).toEqual({auth:false,anon:false,service:false});
  expect((await db.query('SELECT private.fiscal_stage_ready($1) ready',[org])).rows[0].ready).toBe(false);
  expect(await state()).toEqual(before);
 });
 it('actual source reader derives exact saved IDs/digests/overnight and blockers but never certifies missing dates, opening or readiness',async ctx=>{
  if(!available)return ctx.skip();await db.query('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[ids.users.owner,branch2]);
  const before=await state(),original=await records();const report=await inspect(ids.users.owner);
  expect(report).toMatchObject({success:true,ready:false,observed_only:true});
  expect(Object.keys(report.branches!).sort()).toEqual([ids.branchA,branch2].sort());
  const a=report.branches![ids.branchA],b=report.branches![branch2];
  expect(a).toMatchObject({ready:false,candidate_start:first,revision:0,missing_dates:[gap],invalid_dates:[],duplicate_dates:[],nonoperation_certified:false});
  expect(a.blockers).toEqual(expect.arrayContaining(['FISCAL_OPENING_UNVERIFIED','FISCAL_OPERATING_START_UNVERIFIED','FISCAL_COMMITTED_FENCE_NOT_READY']));
  expect(a.sources.map(s=>s.id)).toEqual([a1,a2]);expect(a.sources[1]).toMatchObject({business_date:end,blocker:null});
  expect(new Date(a.sources[1].window_end).toISOString()).toBe('2026-01-01T01:00:00.000Z');
  expect(b).toMatchObject({ready:false,missing_dates:[first,gap],invalid_dates:[end],sources:[{id:bad,blocker:'SAVED_CLOSE_BEFORE_WINDOW_END'}]});
  for(const entry of [...a.sources,...b.sources])expect(original).toContainEqual({id:entry.id,digest:entry.digest});
  expect(await inspect(ids.users.owner)).toEqual(report);expect(await records()).toEqual(original);expect(await state()).toEqual(before);
 });
 it('missing registry/boundary or elapsed end refuses certification; new genuine source changes observations, not prior source digests',async ctx=>{
  if(!available)return ctx.skip();await db.query('SAVEPOINT evidence_changes');
  try{
   await db.query('UPDATE private.fiscal_period_registry SET first_period_start=NULL WHERE branch_id=$1',[branch2]);
   expect((await inspect(ids.users.owner)).branches![branch2]).toMatchObject({ready:false,blockers:['FISCAL_BOUNDARY_UNVERIFIED'],sources:[]});
   await db.query('DELETE FROM private.fiscal_period_registry WHERE branch_id=$1',[branch2]);
   expect((await inspect(ids.users.owner)).branches![branch2]).toMatchObject({ready:false,blockers:['FISCAL_REGISTRY_REQUIRED'],sources:[]});
   expect(await inspect(ids.users.owner,org,'2099-12-31')).toEqual({success:false,error:'FISCAL_END_NOT_ELAPSED'});
   const prior=(await inspect(ids.users.owner)).branches![ids.branchA];const added=await source(ids.branchA,gap);
   const next=(await inspect(ids.users.owner)).branches![ids.branchA];
   expect(next).toMatchObject({ready:false,missing_dates:[],invalid_dates:[],nonoperation_certified:false});
   expect(next.sources.map(s=>s.id)).toEqual([a1,added,a2]);
   expect(next.sources.filter(s=>s.id!==added)).toEqual(prior.sources);
   expect(next.blockers).toContain('FISCAL_OPENING_UNVERIFIED');
   expect((await state()).packets).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT evidence_changes');await db.query('RELEASE SAVEPOINT evidence_changes');}
 });
});