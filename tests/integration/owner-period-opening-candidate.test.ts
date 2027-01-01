import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl(),local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Row={key:string;account_label:string;zero_eligible:boolean;account_type:string};
type Scope={success:boolean;error?:string;scope_digest:string;rows:Row[];latest?:{scope_current:boolean;choices:unknown[]};uncovered_accounts:number};
describe.skipIf(!local)('owner-only opening evidence proposals, not operational balances',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',sibling='',cash='',emptyCash='';
 const open='2025-01-01',end='2025-01-31';
 async function q(s:string,p:unknown[]=[]){return (await db.query(s,p)).rows;}
 async function account(branch:string,label:string,organization:string){const coa=(await q("INSERT INTO public.chart_of_accounts(branch_id,code,name,account_type,is_active) VALUES($1,$2,$3,'asset',true) RETURNING id",[branch,randomUUID().slice(0,10),label]))[0].id;
  return (await q("INSERT INTO public.treasury_accounts(branch_id,organization_id,account_id,account_type,account_name,scope,kind,is_active,is_primary,opening_balance) VALUES($1,$2,$3,'cash',$4,'branch','branch_cash',true,false,0) RETURNING id",[branch,organization,coa,label]))[0].id as string;
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await q('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA]))[0].organization_id;
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN('owner','branch_manager','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'])]);
  sibling=(await q("INSERT INTO public.branches(name,organization_id,is_active) VALUES('QA no history',$1,true) RETURNING id",[org]))[0].id;
  await q("INSERT INTO public.branch_settings(branch_id,currency) VALUES($1,'EGP'),($2,'EGP') ON CONFLICT(branch_id) DO UPDATE SET currency='EGP'",[ids.branchA,sibling]);
  cash=await account(ids.branchA,'QA actual cash',org);emptyCash=await account(sibling,'QA unused cash',org);
  await q("INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot) VALUES($1,'2025-01-31','closed','2025-02-01T03:01:00+02','2025-02-01T03:01:00+02',$2::jsonb)",[ids.branchA,JSON.stringify({window_start:'2025-01-31T08:00:00+02:00',window_end:'2025-02-01T03:00:00+02:00',business_day_mode:'fixed_time',currency:'EGP',cash_after_outflows:18.45,payment_methods:[{method:'card',sales_total:12}]})]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function load(actor:string,branch=ids.branchA):Promise<Scope>{
  const r=await runAs(db,actor,'SELECT public.get_owner_period_opening_candidates($1,$2,$3) r',[branch,open,end]);expect(r.error).toBeUndefined();return r.rows[0].r as Scope;
 }
 async function save(actor:string,s:Scope,id:string,choices:object,branch=ids.branchA){
  const r=await runAsPersist(db,actor,'SELECT public.save_owner_period_opening_candidates($1,$2,$3,$4,$5,$6::jsonb) r',[branch,open,end,s.scope_digest,id,JSON.stringify(choices)]);expect(r.error).toBeUndefined();return r.rows[0].r as {success:boolean;error?:string;reference?:string};
 }
 it('bound owner-only choices, explicit zero only for unrecorded cash; immutable proposal and stale refusal',async ctx=>{
  if(!available)return ctx.skip();
  expect(await load(ids.users.branch_manager)).toMatchObject({success:false,error:'FISCAL_REVIEW_OWNER_REQUIRED'});
  expect(await load(ids.users.owner,ids.branchB)).toMatchObject({success:false,error:'FISCAL_REVIEW_OWNER_REQUIRED'});
  expect(await load(ids.users.owner)).toMatchObject({success:false,error:'FISCAL_REVIEW_ACTIVE_BRANCH_SCOPE_INCOMPLETE'});
  await q('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[ids.users.owner,sibling]);
  const s=await load(ids.users.owner);expect(s,JSON.stringify(s)).toMatchObject({success:true,opening_date:'2025-02-01',proposal_only:true,period_sealed:false,operational_balance_changed:false,historically_certified:false});
  const a=s.rows.find(x=>x.account_label==='QA actual cash')!,z=s.rows.find(x=>x.account_label==='QA unused cash')!;
  expect(a).toMatchObject({zero_eligible:false});expect(z).toMatchObject({zero_eligible:true});
  expect(JSON.stringify(s)).not.toContain(cash);expect(JSON.stringify(s)).not.toContain(emptyCash);expect(JSON.stringify(s)).not.toContain('account_digest');
  const digestBefore=await q("SELECT id,md5(to_jsonb(t)::text) digest FROM public.treasury_accounts t WHERE id IN($1,$2) ORDER BY id",[cash,emptyCash]);
  const closeBefore=await q("SELECT id,md5(to_jsonb(d)::text) digest FROM public.daily_closes d WHERE branch_id=$1",[ids.branchA]);
  expect(await save(ids.users.branch_manager,s,randomUUID(),{[a.key]:{mode:'unavailable'}})).toMatchObject({success:false,error:'FISCAL_REVIEW_OWNER_REQUIRED'});
  expect(await save(ids.users.owner,s,randomUUID(),{[a.key]:{mode:'new_reporting_zero'}})).toMatchObject({success:false,error:'OWNER_OPENING_ZERO_NOT_ALLOWED'});
  expect(await save(ids.users.owner,s,randomUUID(),{[a.key]:{mode:'document_candidate',amount:18.45,document_date:'2025-02-02',reference:'Count 1'}})).toMatchObject({success:false,error:'OWNER_OPENING_DOCUMENT_INVALID'});
  expect(await save(ids.users.owner,s,randomUUID(),{[a.key]:{mode:'document_candidate',amount:18.45,document_date:end,reference:'01234567890123'}})).toMatchObject({success:false,error:'OWNER_OPENING_DOCUMENT_INVALID'});
  expect(await save(ids.users.owner,s,randomUUID(),{['f'.repeat(32)]:{mode:'unavailable'}})).toMatchObject({success:false,error:'OWNER_OPENING_ACCOUNT_UNKNOWN'});
  const choices={[a.key]:{mode:'document_candidate',amount:18.45,document_date:end,reference:'Count 1'},[z.key]:{mode:'new_reporting_zero'}};
  const id=randomUUID();const saved=await save(ids.users.owner,s,id,choices);expect(saved,JSON.stringify(saved)).toMatchObject({success:true,count:2,proposal_only:true,operational_balance_changed:false,period_sealed:false,historically_certified:false});
  expect(await save(ids.users.owner,s,id,choices)).toMatchObject({success:true,reference:saved.reference});
  expect(await save(ids.users.owner,s,id,{[a.key]:{mode:'unavailable'}})).toMatchObject({success:false,error:'OWNER_OPENING_REQUEST_CONFLICT'});
  const stored=await load(ids.users.owner);expect(stored.latest).toMatchObject({scope_current:true,choices:expect.arrayContaining([expect.objectContaining({key:a.key,amount:18.45,mode:'document_candidate'}),expect.objectContaining({key:z.key,amount:0,mode:'new_reporting_zero'})])});
  expect(await q("SELECT id,md5(to_jsonb(t)::text) digest FROM public.treasury_accounts t WHERE id IN($1,$2) ORDER BY id",[cash,emptyCash])).toEqual(digestBefore);
  expect(await q("SELECT id,md5(to_jsonb(d)::text) digest FROM public.daily_closes d WHERE branch_id=$1",[ids.branchA])).toEqual(closeBefore);
  expect((await q("SELECT count(*)::int n FROM private.owner_period_opening_candidate WHERE organization_id=$1",[org]))[0].n).toBe(1);
  expect((await q("SELECT has_table_privilege('authenticated','private.owner_period_opening_candidate','SELECT') auth,has_function_privilege('anon','public.save_owner_period_opening_candidates(uuid,date,date,text,uuid,jsonb)','EXECUTE') anon,has_function_privilege('service_role','public.save_owner_period_opening_candidates(uuid,date,date,text,uuid,jsonb)','EXECUTE') service"))[0]).toEqual({auth:false,anon:false,service:false});
  await q("UPDATE public.treasury_accounts SET opening_balance=1 WHERE id=$1",[emptyCash]);
  expect(await save(ids.users.owner,s,randomUUID(),choices)).toMatchObject({success:false,error:'OWNER_OPENING_SCOPE_CHANGED'});
  const changed=await load(ids.users.owner);expect(changed.latest).toMatchObject({scope_current:false,choices:[]});
  expect(changed.rows.find(x=>x.key===z.key)).toMatchObject({zero_eligible:false});
 });
});
