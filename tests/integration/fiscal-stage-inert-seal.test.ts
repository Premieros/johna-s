/** Private staged seal contract. Synthetic fixtures only; all writes/definitions roll back. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const required=['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'];
type Result={success:boolean;error?:string;replay?:boolean;receipt_id?:string};
describe.skipIf(!local)('inert owner-only staged fiscal metadata seal, no financial writes',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',branch2='',periodEnd='',periodStart='';
 const closes:Record<string,string>={},packets:Record<string,unknown>={};
 const packet=(branch:string)=>Object.fromEntries(['cash','bank','card','receivables','payables','inventory','transfers','open_work','period_boundary'].map(domain=>[domain,{reference:'QA synthetic evidence '+branch+' '+domain}]));
 const evidence=(scope:string[],start=periodStart,kind='month')=>({period_kind:kind,period_start:start,branches:Object.fromEntries(scope.map(b=>[b,packets[b]]))});
 async function proposal(revisions:Record<string,number>,scope:string[],request=randomUUID(),actor=ids.users.owner,start=periodStart,end=periodEnd,kind='month'){
  const id=randomUUID();
  await db.query('INSERT INTO private.fiscal_close_proposal(id,organization_id,proposed_by,request_id,period_end,branch_revisions,evidence) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,org,actor,request,end,revisions,evidence(scope,start,kind)]);
  return {id,request};
 }
 async function confirm(actor:string,p:{id:string;request:string}):Promise<Result>{
  await db.query("SELECT set_config('app.user_id',$1,true)",[actor]);
  try{return (await db.query<{result:Result}>('SELECT private.fiscal_stage_confirm($1,$2,$3) result',[org,p.id,p.request])).rows[0].result;}
  finally{await db.query('RESET app.user_id');}
 }
 async function snapshot(){
  return (await db.query('SELECT to_jsonb(c) original FROM public.daily_closes c WHERE id=ANY($1::uuid[]) ORDER BY c.id',[Object.values(closes)])).rows;
 }
 async function receipts(){return (await db.query<{n:number}>('SELECT count(*)::int n FROM private.fiscal_period_receipt WHERE organization_id=$1',[org])).rows[0].n;}
 async function registry(){
  return (await db.query<{branch_id:string;sealed_through:string|null;evidence_revision:string}>('SELECT branch_id::text,sealed_through::text,evidence_revision::text FROM private.fiscal_period_registry WHERE organization_id=$1 ORDER BY branch_id',[org])).rows;
 }
 async function rejects(statement:string,args:unknown[],match:RegExp){
  await db.query('SAVEPOINT stage_reject');
  try{await expect(db.query(statement,args)).rejects.toThrow(match);}
  finally{await db.query('ROLLBACK TO SAVEPOINT stage_reject');await db.query('RELEASE SAVEPOINT stage_reject');}
 }
 async function verified(branch:string,revision:number,end=periodEnd,close=closes[branch]){
  await db.query(`INSERT INTO private.fiscal_verified_branch_packet(organization_id,branch_id,period_end,evidence_revision,daily_close_id,original_close_digest,packet)
   SELECT $1,$2,$3,$4,c.id,md5(to_jsonb(c)::text),$6 FROM public.daily_closes c WHERE c.id=$5`,[org,branch,end,revision,close,packets[branch]]);
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  branch2=(await db.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES('QA fiscal second active branch',$1) RETURNING id",[org])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','branch_manager','super_admin')",[JSON.stringify(required)]);
  const d=(await db.query<{last:string;first:string}>("SELECT (date_trunc('year',now() AT TIME ZONE 'Africa/Cairo')::date-interval '1 year'+interval '1 month'-interval '1 day')::date::text last,(date_trunc('year',now() AT TIME ZONE 'Africa/Cairo')::date-interval '1 year')::date::text first")).rows[0];periodEnd=d.last;periodStart=d.first;
  for(const branch of [ids.branchA,branch2]){
   closes[branch]=(await db.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
     VALUES($1,$2,'closed',now()-interval '1 day',jsonb_build_object('sentinel','QA original immutable close')) RETURNING id`,[branch,periodEnd])).rows[0].id;
   packets[branch]=packet(branch);
   await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,evidence_revision,first_period_start) VALUES($1,$2,0,$3)',[branch,org,periodStart]);
  }
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('owner eligibility does not activate: real staged predicate hard-denies all sealing and grants nothing',async ctx=>{
  if(!available)return ctx.skip();
  const p=await proposal({[ids.branchA]:0,[branch2]:0},[ids.branchA,branch2]);
  expect(await confirm(ids.users.super_admin,p)).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect(await confirm(ids.users.branch_manager,p)).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect(await confirm(ids.users.owner,p)).toMatchObject({success:false,error:'FISCAL_INTEGRATION_NOT_READY'});
  expect(await receipts()).toBe(0);
  expect((await registry()).every(r=>r.sealed_through===null)).toBe(true);
  const acl=(await db.query("SELECT has_function_privilege('authenticated','private.fiscal_stage_confirm(uuid,uuid,uuid)','EXECUTE') auth,has_function_privilege('anon','private.fiscal_stage_confirm(uuid,uuid,uuid)','EXECUTE') anon,has_function_privilege('service_role','private.fiscal_stage_confirm(uuid,uuid,uuid)','EXECUTE') service")).rows[0];
  expect(acl).toEqual({auth:false,anon:false,service:false});
  for(const table of ['fiscal_verified_branch_packet','fiscal_period_receipt']){
   const acl=(await db.query("SELECT has_table_privilege('authenticated',$1,'INSERT') auth,has_table_privilege('service_role',$1,'INSERT') service,has_table_privilege('anon',$1,'SELECT') anon",['private.'+table])).rows[0];
   expect(acl).toEqual({auth:false,service:false,anon:false});
  }
 });
 it('synthetic-only readiness substitute exercises exact complete scope, immutable evidence, stale proposal and atomic receipt',async ctx=>{
  if(!available)return ctx.skip();
  await db.query('SAVEPOINT synthetic_readiness');
  const original=await snapshot();
  try{
   // Temporary native test substitute in this rollback-only, isolated fixture.
   // Installed migration itself always returns false and cannot be activated by a flag.
   await db.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
   const partial=await proposal({[ids.branchA]:0},[ids.branchA]);
   // Existing Jonah's branch authority is explicit; active owner membership alone
   // does not provide access to a second branch. Prove that refusal first.
   expect(await confirm(ids.users.owner,partial)).toMatchObject({success:false,error:'FISCAL_SCOPE_UNKNOWN'});
   await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
   expect((await db.query<{allowed:boolean}>('SELECT public.user_may_access_branch($1) allowed',[branch2])).rows[0].allowed).toBe(false);
   await db.query('RESET app.user_id');
   // Synthetic legitimate secondary-branch grant, matching existing native
   // owner_crossbranch_expense_report fixture; retained only in outer rollback.
   await db.query('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT(user_id,branch_id) DO NOTHING',[ids.users.owner,branch2]);
   await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
   expect((await db.query<{allowed:boolean}>('SELECT public.user_may_access_branch($1) allowed',[branch2])).rows[0].allowed).toBe(true);
   await db.query('RESET app.user_id');
   expect(await confirm(ids.users.owner,partial)).toMatchObject({success:false,error:'FISCAL_STALE_PROPOSAL'});
   const stale=await proposal({[ids.branchA]:0,[branch2]:0},[ids.branchA,branch2]);
   await db.query('UPDATE private.fiscal_period_registry SET evidence_revision=1 WHERE branch_id=$1',[ids.branchA]);
   expect(await confirm(ids.users.owner,stale)).toMatchObject({success:false,error:'FISCAL_STALE_PROPOSAL'});
   const current=await proposal({[ids.branchA]:1,[branch2]:0},[ids.branchA,branch2]);
   await db.query('UPDATE private.fiscal_period_registry SET first_period_start=NULL WHERE branch_id=$1',[branch2]);
   expect(await confirm(ids.users.owner,current)).toMatchObject({success:false,error:'FISCAL_OPENING_BOUNDARY_REQUIRED'});
   await db.query('UPDATE private.fiscal_period_registry SET first_period_start=$2 WHERE branch_id=$1',[branch2,periodStart]);
   expect(await confirm(ids.users.owner,current)).toMatchObject({success:false,error:'FISCAL_VERIFIED_EVIDENCE_REQUIRED'});
   await verified(ids.branchA,1);expect(await confirm(ids.users.owner,current)).toMatchObject({success:false,error:'FISCAL_VERIFIED_EVIDENCE_REQUIRED'});
   await verified(branch2,0);
   // Evidence is immutable. Synthetic packet records point to exact original saved close hashes,
   // not user-provided or recalculated balances. Future real materializer remains absent.
   await rejects("UPDATE private.fiscal_verified_branch_packet SET packet='{}' WHERE branch_id=$1",[ids.branchA],/FISCAL_EVIDENCE_IMMUTABLE/);
   await db.query('SAVEPOINT synthetic_seal');
   const tentative=await confirm(ids.users.owner,current);expect(tentative).toMatchObject({success:true,replay:false});expect(await receipts()).toBe(1);
   await db.query('ROLLBACK TO SAVEPOINT synthetic_seal');await db.query('RELEASE SAVEPOINT synthetic_seal');
   expect(await receipts()).toBe(0);expect((await registry()).every(r=>r.sealed_through===null)).toBe(true);
   const confirmed=await confirm(ids.users.owner,current);expect(confirmed).toMatchObject({success:true,replay:false});expect(await receipts()).toBe(1);
   expect((await registry()).every(r=>r.sealed_through===periodEnd)).toBe(true);
   expect(await confirm(ids.users.owner,current)).toMatchObject({success:true,replay:true,receipt_id:confirmed.receipt_id});
   // Exact replay must revalidate current access and complete organization topology.
   await db.query('DELETE FROM public.user_branch_access WHERE user_id=$1 AND branch_id=$2',[ids.users.owner,branch2]);
   expect(await confirm(ids.users.owner,current)).toMatchObject({success:false,error:'FISCAL_SCOPE_UNKNOWN'});
   await db.query('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2)',[ids.users.owner,branch2]);
   await db.query('SAVEPOINT topology_change');
   try{
    const added=(await db.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES('QA topology addition',$1) RETURNING id",[org])).rows[0].id;
    await db.query('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2)',[ids.users.owner,added]);
    await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,evidence_revision,first_period_start) VALUES($1,$2,0,$3)',[added,org,periodStart]);
    expect(await confirm(ids.users.owner,current)).toMatchObject({success:false,error:'FISCAL_SCOPE_CHANGED'});
   }finally{await db.query('ROLLBACK TO SAVEPOINT topology_change');await db.query('RELEASE SAVEPOINT topology_change');}
   expect(await receipts()).toBe(1);
   expect(await confirm(ids.users.owner,current)).toMatchObject({success:true,replay:true,receipt_id:confirmed.receipt_id});
   expect(await confirm(ids.users.owner,{id:current.id,request:randomUUID()})).toMatchObject({success:false,error:'FISCAL_PROPOSAL_UNKNOWN'});
   await rejects('DELETE FROM private.fiscal_period_receipt WHERE id=$1',[confirmed.receipt_id],/FISCAL_EVIDENCE_IMMUTABLE/);
   for(const branch of [ids.branchA,branch2]){
    await rejects('SELECT private.fiscal_assert_open_date($1,$2,$3)',[org,branch,periodEnd],/FISCAL_PERIOD_SEALED/);
    await db.query('SELECT private.fiscal_assert_open_date($1,$2,($3::date+1))',[org,branch,periodEnd]);
   }
   expect(await snapshot()).toEqual(original);
   const scope=[ids.branchA,branch2],revisions={[ids.branchA]:2,[branch2]:1};
   const year=periodStart.slice(0,4);
   const overlap=await proposal(revisions,scope);
   expect(await confirm(ids.users.owner,overlap)).toMatchObject({success:false,error:'FISCAL_PERIOD_OVERLAP'});
   const annual=await proposal(revisions,scope,randomUUID(),ids.users.owner,year+'-01-01',year+'-12-31','year');
   expect(await confirm(ids.users.owner,annual)).toMatchObject({success:false,error:'FISCAL_ANNUAL_REVIEW_ONLY'});
   const gap=await proposal(revisions,scope,randomUUID(),ids.users.owner,year+'-03-01',year+'-03-31');
   expect(await confirm(ids.users.owner,gap)).toMatchObject({success:false,error:'FISCAL_PERIOD_GAP'});
   expect(await receipts()).toBe(1);
   // The immediately following month has its own original saved evidence and
   // same owner attestations; no reopening of already sealed January.
   const febEnd=(await db.query<{last:string}>("SELECT ($1::date+interval '2 months'-interval '1 day')::date::text last",[periodStart])).rows[0].last;
   const next=await proposal(revisions,scope,randomUUID(),ids.users.owner,year+'-02-01',febEnd);
   expect(await confirm(ids.users.owner,next)).toMatchObject({success:false,error:'FISCAL_VERIFIED_EVIDENCE_REQUIRED'});
   for(const branch of scope){
    const secondClose=(await db.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,report_snapshot)
      VALUES($1,$2,'closed',now()-interval '1 day',jsonb_build_object('sentinel','QA original next month close')) RETURNING id`,[branch,febEnd])).rows[0].id;
    await verified(branch,revisions[branch],febEnd,secondClose);
   }
   expect(await confirm(ids.users.owner,next)).toMatchObject({success:true,replay:false});
   expect(await receipts()).toBe(2);
   expect((await registry()).every(r=>r.sealed_through===febEnd)).toBe(true);
   expect(await snapshot()).toEqual(original);
  }finally{await db.query('ROLLBACK TO SAVEPOINT synthetic_readiness');await db.query('RELEASE SAVEPOINT synthetic_readiness');}
  expect((await db.query<{ready:boolean}>('SELECT private.fiscal_stage_ready($1) ready',[org])).rows[0].ready).toBe(false);
  expect(await receipts()).toBe(0);expect(await snapshot()).toEqual(original);
 });
});
