/** Native canonical source observation only, no live funds or readiness. */
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {randomUUID} from 'node:crypto';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success:boolean;ready?:boolean;observed_only?:boolean;error?:string;branches?:Record<string,{saved_movements:Array<Record<string,unknown>>;verified_opening:null;verified_bank_balance:null;verified_card_settlement:null;verified_physical_cash:null}>;
 candidate_treasury_events?:Array<Record<string,unknown>>;recorded_accounts?:Array<Record<string,unknown>>;blockers?:string[]};
describe.skipIf(!local)('inert private treasury evidence source inspection',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',other='',branch2='',cash2='',a='',b='',legacy='',unmatched='',foreign='';
 const end='2025-12-31',timestamp='2025-12-31T20:00:00Z';
 async function inspect(actor:string,o=org){
  await db.query("SELECT set_config('app.user_id',$1,true)",[actor]);
  try{return (await db.query<{result:Result}>('SELECT private.fiscal_inspect_treasury_evidence($1,$2) result',[o,end])).rows[0].result;}
  finally{await db.query('RESET app.user_id');}
 }
 async function close(branch:string,cash:number,card?:number){
  await db.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
   VALUES($1,$2,'closed','2026-01-01T01:00:00Z','2026-01-01T01:00:00Z',$3)`,[branch,end,{success:true,business_day_mode:'fixed_time',
    window_start:'2025-12-31T06:00:00Z',window_end:'2026-01-01T01:00:00Z',cash_sales:cash+10,cash_expenses:10,cash_purchases:0,
    cash_after_outflows:cash,payment_methods:card===undefined?[]:[{method:'card',sales_total:card}]}]);
 }
 async function transfer(from:string,to:string,fromBranch:string,toBranch:string,o:string,when:string,linked:boolean){
  const id=randomUUID();
  await db.query(`INSERT INTO public.treasury_transactions(id,branch_id,organization_id,transaction_type,from_account_id,to_account_id,from_branch_id,to_branch_id,amount,created_at,reference_type,reference_id)
   VALUES($1,$2,$3,'transfer',$4,$5,$2,$6,12.34,$7,$8,$9)`,[id,fromBranch,o,from,to,toBranch,when,linked?'treasury_transfer':null,linked?id:null]);
  return id;
 }
 async function journal(ref:string,branch:string,kind:string){
  const id=randomUUID();await db.query(`INSERT INTO public.journal_entries(id,branch_id,entry_number,entry_date,reference_type,reference_id,description)
    VALUES($1,$2,$3,$4,$5,$6,'QA source link only')`,[id,branch,'QA-'+id.slice(0,12),end,kind,ref]);
  return id;
 }
 async function records(){
  return (await db.query(`SELECT 'close' kind,c.id::text,md5(to_jsonb(c)::text) digest FROM public.daily_closes c WHERE branch_id=ANY($1::uuid[])
    UNION ALL SELECT 'treasury',t.id::text,md5(to_jsonb(t)::text) FROM public.treasury_transactions t WHERE id=ANY($2::uuid[])
    UNION ALL SELECT 'journal',j.id::text,md5(to_jsonb(j)::text) FROM public.journal_entries j WHERE reference_id=ANY($2::uuid[])
    ORDER BY kind,id`,[[ids.branchA,branch2,ids.branchB],[a,b,legacy,unmatched,foreign]])).rows;
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].id;
  other=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchB])).rows[0].id;
  branch2=(await db.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES('QA finance evidence second branch',$1) RETURNING id",[org])).rows[0].id;
  await db.query('SELECT public.seed_account_mappings($1)',[branch2]);await db.query('SELECT public.seed_treasury_accounts($1)',[branch2]);
  const cashA=(await db.query<{id:string}>('SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_id=$2',[ids.branchA,ids.coaCashA])).rows[0].id;
  const cashB=(await db.query<{id:string}>('SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_id=$2',[ids.branchB,ids.coaCashB])).rows[0].id;
  cash2=(await db.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND account_type='cash' ORDER BY id LIMIT 1",[branch2])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions=(permissions-'accounting.treasury.transfer'-'accounting.treasury.main_cash.pay')||$1::jsonb WHERE role='owner'",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'])]);
  await db.query('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[ids.users.owner,branch2]);
  for(const branch of [ids.branchA,branch2])await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,evidence_revision,first_period_start) VALUES($1,$2,0,$3)',[branch,org,end]);
  await close(ids.branchA,100,40);await close(branch2,0);await close(ids.branchB,999,999);
  a=await transfer(cashA,ids.treasuryBankA,ids.branchA,ids.branchA,org,timestamp,true);
  b=await transfer(cashA,cash2,ids.branchA,branch2,org,timestamp,true);
  legacy=await transfer(cashA,ids.treasuryBankA,ids.branchA,ids.branchA,org,timestamp,false);
  unmatched=await transfer(cashA,ids.treasuryBankA,ids.branchA,ids.branchA,org,'2026-01-01T02:00:00Z',true);
  foreign=await transfer(cashB,ids.treasuryBankB,ids.branchB,ids.branchB,other,timestamp,true);
  await journal(a,ids.branchA,'treasury_transfer');await journal(b,ids.branchA,'treasury_transfer_out');await journal(b,branch2,'treasury_transfer_in');
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('requires existing separate main treasury permission and exact owner scope; denies direct app grants',async ctx=>{
  if(!available)return ctx.skip();expect(await inspect(ids.users.owner)).toEqual({success:false,error:'FISCAL_TREASURY_AUTH_REQUIRED'});
  expect(await inspect(ids.users.owner,other)).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect(await inspect(ids.users.super_admin)).toEqual({success:false,error:'FISCAL_OWNER_REQUIRED'});
  const acl=(await db.query("SELECT has_function_privilege('authenticated','private.fiscal_inspect_treasury_evidence(uuid,date)','EXECUTE') auth,has_function_privilege('anon','private.fiscal_inspect_treasury_evidence(uuid,date)','EXECUTE') anon,has_function_privilege('service_role','private.fiscal_inspect_treasury_evidence(uuid,date)','EXECUTE') service")).rows[0];
  expect(acl).toEqual({auth:false,anon:false,service:false});
  await db.query(`UPDATE public.roles SET permissions=permissions||'["accounting.treasury.transfer"]'::jsonb WHERE role='owner'`);
 });
 it('actual reader keeps exact recorded cash/card separate, opening and settlement unknown, one shared transfer event with endpoint and journal references',async ctx=>{
  if(!available)return ctx.skip();const before=await records(),r=await inspect(ids.users.owner);
  expect(r).toMatchObject({success:true,ready:false,observed_only:true});expect(Object.keys(r.branches!).sort()).toEqual([ids.branchA,branch2].sort());
  expect(r.branches![ids.branchA]).toMatchObject({verified_opening:null,verified_physical_cash:null,verified_bank_balance:null,verified_card_settlement:null,
     saved_movements:[{cash_sales:110,cash_expenses:10,cash_purchases:0,cash_after_outflows:100,card_recorded:40,bank_settled:null}]});
  expect(r.branches![branch2].saved_movements).toMatchObject([{cash_after_outflows:0,card_recorded:null,bank_settled:null}]);
  const events=r.candidate_treasury_events!;expect(events.map(x=>x.id).sort()).toEqual([a,b,legacy,unmatched].sort());
  const find=(id:string)=>events.find(x=>x.id===id);
  expect(find(a)).toMatchObject({recorded_amount:12.34,from_account_type:'cash',to_account_type:'bank',from_work_date:end,to_work_date:end,
    journal_sources:[{branch_id:ids.branchA,reference_type:'treasury_transfer'}],blocker:'TREASURY_LEDGER_AND_SETTLEMENT_UNVERIFIED'});
  expect(find(b)).toMatchObject({from_branch_id:ids.branchA,to_branch_id:branch2,from_work_date:end,to_work_date:end,blocker:'TREASURY_LEDGER_AND_SETTLEMENT_UNVERIFIED'});
  expect((find(b)?.journal_sources as unknown[])).toHaveLength(2);
  expect(find(legacy)).toMatchObject({blocker:'TREASURY_REFERENCE_UNVERIFIED',journal_sources:null});
  expect(find(unmatched)).toMatchObject({blocker:'TREASURY_DATE_ATTRIBUTION_UNVERIFIED',from_work_date:null,to_work_date:null});
  expect(JSON.stringify(r)).not.toContain(foreign);expect(r.recorded_accounts!.every(x=>x.verified_opening===null&&x.verified_physical_or_settled_balance===null)).toBe(true);
  expect(await inspect(ids.users.owner)).toEqual(r);expect(await records()).toEqual(before);
  expect((await db.query('SELECT private.fiscal_stage_ready($1) ready',[org])).rows[0].ready).toBe(false);
  expect((await db.query('SELECT count(*)::int n FROM private.fiscal_verified_branch_packet')).rows[0].n).toBe(0);
 });
});