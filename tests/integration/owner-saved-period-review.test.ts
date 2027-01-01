import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl(),local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Review={success:boolean;error?:string;branches:Array<{branch_id:string;name:string}>;rows:Array<{branch_id:string;business_date:string;source_status:string;recorded_cash:number|null;recorded_card:number|null;recorded_currency:string|null}>};
describe.skipIf(!local)('owner-only actual organization saved-close review, read only',()=>{
 let db:pg.Client,ids:RlsIds,available=false,sibling='',inactive='',org='';
 async function q(s:string,p:unknown[]=[]){return (await db.query(s,p)).rows;}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA]))[0].organization_id;
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN('owner','branch_manager','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'])]);
  sibling=(await q("INSERT INTO public.branches(name,organization_id,is_active) VALUES('QA sibling',$1,true) RETURNING id",[org]))[0].id;
  inactive=(await q("INSERT INTO public.branches(name,organization_id,is_active) VALUES('QA inactive',$1,false) RETURNING id",[org]))[0].id;
  async function close(branch:string,day:string,cutoff:string,closed:string,snapshot:object){
   await q("INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot) VALUES($1,$2,'closed',$3,$3,$4::jsonb)",[branch,day,closed,JSON.stringify({...snapshot,window_end:cutoff})]);
  }
  await close(ids.branchA,'2025-01-01','2025-01-02T03:00:00+02:00','2025-01-02T03:01:00+02:00',{business_day_mode:'fixed_time',window_start:'2025-01-01T08:00:00+02:00',cash_after_outflows:-12.35,payment_methods:[{method:'card',sales_total:45.67}],currency:'EGP',private_marker:'must not leave source'});
  await close(ids.branchA,'2025-01-02','2025-01-03T03:00:00+02:00','2025-01-02T23:59:00+02:00',{business_day_mode:'fixed_time',window_start:'2025-01-02T08:00:00+02:00',cash_after_outflows:25.12,payment_methods:[]});
  await close(ids.branchA,'2025-01-03','invalid-date','2025-01-04T03:01:00+02:00',{business_day_mode:'fixed_time',window_start:'2025-01-03T08:00:00+02:00',payment_methods:[{method:'card',sales_total:9},{method:'cash'}]});
  await close(sibling,'2025-01-01','2025-01-02T03:00:00+02:00','2025-01-02T03:01:00+02:00',{business_day_mode:'fixed_time',window_start:'2025-01-01T08:00:00+02:00',cash_after_outflows:100,payment_methods:[{method:'card',sales_total:0}]});
  await close(ids.branchB,'2025-01-01','2025-01-02T03:00:00+02:00','2025-01-02T03:01:00+02:00',{business_day_mode:'fixed_time',window_start:'2025-01-01T08:00:00+02:00',cash_after_outflows:9999,payment_methods:[]});
  await close(inactive,'2025-01-01','2025-01-02T03:00:00+02:00','2025-01-02T03:01:00+02:00',{business_day_mode:'fixed_time',window_start:'2025-01-01T08:00:00+02:00',cash_after_outflows:8888,payment_methods:[]});
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function review(actor:string,branch=ids.branchA,from='2025-01-01',to='2025-01-31'){
  const r=await runAs(db,actor,'SELECT public.get_fiscal_owner_saved_period_review($1,$2,$3) r',[branch,from,to]);expect(r.error).toBeUndefined();return r.rows[0].r as Review;
 }
 it('refuses nonowner, foreign scope and ungranted sibling then reads all authorized branches without edits',async ctx=>{
  if(!available)return ctx.skip();
  expect(await review(ids.users.super_admin)).toMatchObject({success:false,error:'FISCAL_REVIEW_OWNER_REQUIRED'});
  expect(await review(ids.users.branch_manager)).toMatchObject({success:false,error:'FISCAL_REVIEW_OWNER_REQUIRED'});
  expect(await review(ids.users.owner,ids.branchB)).toMatchObject({success:false,error:'FISCAL_REVIEW_OWNER_REQUIRED'});
  expect(await review(ids.users.owner)).toMatchObject({success:false,error:'FISCAL_REVIEW_ACTIVE_BRANCH_SCOPE_INCOMPLETE'});
  await q('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[ids.users.owner,sibling]);
  const before=await q("SELECT id,md5(to_jsonb(c)::text) digest FROM public.daily_closes c WHERE business_date BETWEEN '2025-01-01' AND '2025-01-31' ORDER BY id");
  expect(await review(ids.users.owner,ids.branchA,'2025-01-02','2025-01-31')).toMatchObject({success:false,error:'FISCAL_REVIEW_PERIOD_INVALID'});
  const r=await review(ids.users.owner);
  expect(r,JSON.stringify(r)).toMatchObject({success:true,review_only:true,period_sealed:false,opening_applied:false,historically_certified:false,owner_confirmation_available:false,
   summary:{expected_dates:62,recorded_consistent:2,missing_saved_close:58,not_elapsed_or_not_saved:0,unresolved_saved_dates:2,inactive_branch_count:1}});
  expect(r.branches.map(x=>x.branch_id).sort()).toEqual([ids.branchA,sibling].sort());expect(r.rows).toHaveLength(62);
  expect(r.rows.find(x=>x.branch_id===ids.branchA&&x.business_date==='2025-01-01')).toMatchObject({source_status:'recorded_consistent',recorded_cash:-12.35,recorded_card:45.67,recorded_currency:'EGP'});
  expect(r.rows.find(x=>x.branch_id===ids.branchA&&x.business_date==='2025-01-02')).toMatchObject({source_status:'saved_window_conflicting',recorded_cash:25.12,recorded_card:null,recorded_currency:null});
  expect(r.rows.find(x=>x.branch_id===ids.branchA&&x.business_date==='2025-01-03')).toMatchObject({source_status:'saved_window_unverified',recorded_cash:null,recorded_card:null});
  expect(r.rows.find(x=>x.branch_id===sibling&&x.business_date==='2025-01-01')).toMatchObject({source_status:'recorded_consistent',recorded_cash:100,recorded_card:0});
  expect(r.rows.find(x=>x.branch_id===ids.branchA&&x.business_date==='2025-01-04')).toMatchObject({source_status:'missing_saved_close',recorded_cash:null,recorded_card:null});
  expect(JSON.stringify(r)).not.toContain('must not leave source');expect(JSON.stringify(r)).not.toContain(ids.branchB);expect(JSON.stringify(r)).not.toContain(inactive);
  const after=await q("SELECT id,md5(to_jsonb(c)::text) digest FROM public.daily_closes c WHERE business_date BETWEEN '2025-01-01' AND '2025-01-31' ORDER BY id");expect(after).toEqual(before);
  await q("UPDATE public.roles SET permissions=permissions-'accounting.reconciliation.manage' WHERE role='owner'");
  expect(await review(ids.users.owner)).toMatchObject({success:false,error:'FISCAL_REVIEW_OWNER_REQUIRED'});
  expect((await q("SELECT has_function_privilege('anon','public.get_fiscal_owner_saved_period_review(uuid,date,date)','EXECUTE') anon,has_function_privilege('authenticated','public.get_fiscal_owner_saved_period_review(uuid,date,date)','EXECUTE') authenticated,has_function_privilege('service_role','public.get_fiscal_owner_saved_period_review(uuid,date,date)','EXECUTE') service"))[0]).toEqual({anon:false,authenticated:true,service:false});
 });
});
