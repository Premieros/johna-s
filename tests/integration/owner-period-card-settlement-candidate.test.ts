import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl(),local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);

type Scope={success:boolean;error?:string;scope_digest:string;account_scope_digest:string;branches:Array<{key:string;branch_id:string;currency:string}>;organization_row?:{key:string;currency:string};latest?:{scope_current:boolean;scope_mode:string;choices:unknown[];scope_complete:boolean}};
describe.skipIf(!local)('actual owner external card settlement evidence, not bank or sales balance',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',sibling='',cash='';
 const from='2025-01-01',end='2025-01-31';
 async function q(s:string,p:unknown[]=[]){return (await db.query(s,p)).rows;}
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA]))[0].organization_id;
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN('owner','branch_manager','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'])]);
  sibling=(await q("INSERT INTO public.branches(name,organization_id,is_active) VALUES('QA second branch',$1,true) RETURNING id",[org]))[0].id;
  await q("INSERT INTO public.branch_settings(branch_id,currency) VALUES($1,'EGP'),($2,'EGP') ON CONFLICT(branch_id) DO UPDATE SET currency='EGP'",[ids.branchA,sibling]);
  cash=(await q("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_type='cash' LIMIT 1",[ids.branchA]))[0].id;
  await q("INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot) VALUES($1,'2025-01-31','closed','2025-02-01T03:01:00+02','2025-02-01T03:01:00+02',$2::jsonb)",[ids.branchA,JSON.stringify({window_start:'2025-01-31T08:00:00+02:00',window_end:'2025-02-01T03:00:00+02:00',business_day_mode:'fixed_time',currency:'EGP',cash_after_outflows:18.45,payment_methods:[{method:'card',sales_total:12}]})]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function load(actor:string,branch=ids.branchA):Promise<Scope>{
  const r=await runAs(db,actor,'SELECT public.get_owner_period_card_settlement_candidates($1,$2,$3) r',[branch,from,end]);expect(r.error).toBeUndefined();return r.rows[0].r as Scope;
 }
 async function save(actor:string,s:Scope,id:string,choices:object,mode='branches'){
  const r=await runAsPersist(db,actor,'SELECT public.save_owner_period_card_settlement_candidates($1,$2,$3,$4,$5,$6,$7::jsonb) r',[ids.branchA,from,end,s.scope_digest,id,mode,JSON.stringify(choices)]);expect(r.error).toBeUndefined();return r.rows[0].r as {success:boolean;error?:string;reference?:string};
 }
 it('requires actual owner, exact branch or organization scope and boundary document; no assumed zero, no balance/closure change',async ctx=>{
  if(!available)return ctx.skip();
  expect(await load(ids.users.branch_manager)).toMatchObject({success:false,error:'FISCAL_REVIEW_OWNER_REQUIRED'});
  expect(await load(ids.users.owner,ids.branchB)).toMatchObject({success:false,error:'FISCAL_REVIEW_OWNER_REQUIRED'});
  expect(await load(ids.users.owner)).toMatchObject({success:false,error:'FISCAL_REVIEW_ACTIVE_BRANCH_SCOPE_INCOMPLETE'});
  await q('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[ids.users.owner,sibling]);
  const s=await load(ids.users.owner);expect(s,JSON.stringify(s)).toMatchObject({success:true,opening_date:'2025-02-01',provider_population_recorded_in_system:false,proposal_only:true,period_sealed:false,operational_balance_changed:false,historically_certified:false});
  const a=s.branches.find(x=>x.branch_id===ids.branchA)!,b=s.branches.find(x=>x.branch_id===sibling)!,o=s.organization_row!;
  expect(s.branches).toHaveLength(2);expect(o.currency).toBe('EGP');expect(s.latest).toBeNull();expect(JSON.stringify(s)).not.toContain(cash);
  const before=await q("SELECT id,md5(to_jsonb(t)::text) digest FROM public.treasury_accounts t WHERE branch_id=$1 ORDER BY id",[ids.branchA]);
  const closes=await q("SELECT id,md5(to_jsonb(d)::text) digest FROM public.daily_closes d WHERE branch_id=$1",[ids.branchA]);
  const statement={mode:'statements',all_providers:true,providers:[{provider_label:'QA provider A',amount:5.25,document_date:end,reference:'Stmt A'},{provider_label:'QA provider B',amount:-1.20,document_date:'2025-02-01',reference:'Stmt B'}]};
  const none={mode:'documented_none',all_providers:true,document_date:end,reference:'Verified none ref'};
  expect(await save(ids.users.branch_manager,s,randomUUID(),{[a.key]:statement})).toMatchObject({success:false,error:'FISCAL_REVIEW_OWNER_REQUIRED'});
  expect(await save(ids.users.owner,s,randomUUID(),{[b.key]:{mode:'documented_none'}})).toMatchObject({success:false,error:'OWNER_CARD_DOCUMENT_INVALID'});
  expect(await save(ids.users.owner,s,randomUUID(),{[a.key]:{...statement,providers:[statement.providers[0],{...statement.providers[1],provider_label:'qa provider a'}]}})).toMatchObject({success:false,error:'OWNER_CARD_DOCUMENT_INVALID'});
  expect(await save(ids.users.owner,s,randomUUID(),{[a.key]:{...statement,providers:[{...statement.providers[0],document_date:'2025-02-02'}]}})).toMatchObject({success:false,error:'OWNER_CARD_DOCUMENT_INVALID'});
  expect(await save(ids.users.owner,s,randomUUID(),{[b.key]:{...none,reference:'012345678901234'}})).toMatchObject({success:false,error:'OWNER_CARD_DOCUMENT_INVALID'});
  expect(await save(ids.users.owner,s,randomUUID(),{[a.key]:statement,[o.key]:none})).toMatchObject({success:false,error:'OWNER_CARD_COORDINATE_UNKNOWN'});
  const id=randomUUID(),choices={[a.key]:statement,[b.key]:none};
  const saved=await save(ids.users.owner,s,id,choices);expect(saved,JSON.stringify(saved)).toMatchObject({success:true,documented_count:2,expected_count:2,scope_complete:true,proposal_only:true,operational_balance_changed:false,period_sealed:false,historically_certified:false});
  expect(await save(ids.users.owner,s,id,choices)).toMatchObject({success:true,reference:saved.reference});
  expect(await save(ids.users.owner,s,id,{[a.key]:statement,[b.key]:{mode:'unavailable'}})).toMatchObject({success:false,error:'OWNER_CARD_REQUEST_CONFLICT'});
  const stored=await load(ids.users.owner);expect(stored.latest).toMatchObject({scope_current:true,scope_mode:'branches',scope_complete:true,choices:expect.arrayContaining([expect.objectContaining({key:a.key,mode:'statements',providers:statement.providers}),expect.objectContaining({key:b.key,mode:'documented_none',proposed_unsettled_amount:0})])});
  expect(await save(ids.users.owner,s,randomUUID(),{[a.key]:statement,[b.key]:{mode:'unavailable'}})).toMatchObject({success:true,documented_count:1,expected_count:2,scope_complete:false});
  expect(await save(ids.users.owner,s,randomUUID(),{[o.key]:statement},'organization')).toMatchObject({success:true,documented_count:1,expected_count:1,scope_complete:true});
  expect((await load(ids.users.owner)).latest).toMatchObject({scope_current:true,scope_mode:'organization',scope_complete:true,choices:[expect.objectContaining({key:o.key,mode:'statements'})]});
  expect(await q("SELECT id,md5(to_jsonb(t)::text) digest FROM public.treasury_accounts t WHERE branch_id=$1 ORDER BY id",[ids.branchA])).toEqual(before);
  expect(await q("SELECT id,md5(to_jsonb(d)::text) digest FROM public.daily_closes d WHERE branch_id=$1",[ids.branchA])).toEqual(closes);
  expect((await q("SELECT count(*)::int n FROM private.owner_period_card_settlement_candidate WHERE organization_id=$1",[org]))[0].n).toBe(3);
  expect((await q("SELECT has_table_privilege('authenticated','private.owner_period_card_settlement_candidate','SELECT') auth,has_function_privilege('anon','public.save_owner_period_card_settlement_candidates(uuid,date,date,text,uuid,text,jsonb)','EXECUTE') anon,has_function_privilege('service_role','public.save_owner_period_card_settlement_candidates(uuid,date,date,text,uuid,text,jsonb)','EXECUTE') service"))[0]).toEqual({auth:false,anon:false,service:false});
  await q("UPDATE public.treasury_accounts SET opening_balance=opening_balance+1 WHERE id=$1",[cash]);
  expect(await save(ids.users.owner,s,randomUUID(),choices)).toMatchObject({success:false,error:'OWNER_CARD_SCOPE_CHANGED'});
  const changed=await load(ids.users.owner);expect(changed.latest).toMatchObject({scope_current:false,choices:[]});
 });
});
