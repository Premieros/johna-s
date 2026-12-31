/** Native synthetic owner-only review eligibility; no close or balance operation. */
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const required=['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'];
describe.skipIf(!local)('fiscal review eligibility only',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='';
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','branch_manager','super_admin')",[JSON.stringify(required)]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function eligible(actor:string,branch:string){
  const r=await runAs(db,actor,'SELECT public.can_review_fiscal_period($1) AS eligible',[branch]);
  expect(r.error).toBeUndefined();return r.rows[0].eligible;
 }
 it('only the real active selected-organization owner with review rights qualifies',async ctx=>{
  if(!available)return ctx.skip();
  expect(await eligible(ids.users.owner,ids.branchA)).toBe(true);
  expect(await eligible(ids.users.owner,ids.branchB)).toBe(false);
  expect(await eligible(ids.users.branch_manager,ids.branchA)).toBe(false);
  expect(await eligible(ids.users.super_admin,ids.branchA)).toBe(false);
 });
 it('review authority fails closed when current permission, branch or membership is withdrawn',async ctx=>{
  if(!available)return ctx.skip();
  await db.query("UPDATE public.roles SET permissions=permissions-'accounting.reconciliation.manage' WHERE role='owner'");
  expect(await eligible(ids.users.owner,ids.branchA)).toBe(false);
  await db.query("UPDATE public.roles SET permissions=permissions||'[\"accounting.reconciliation.manage\"]'::jsonb WHERE role='owner'");
  await db.query('UPDATE public.branches SET is_active=false WHERE id=$1',[ids.branchA]);
  expect(await eligible(ids.users.owner,ids.branchA)).toBe(false);
  await db.query('UPDATE public.branches SET is_active=true WHERE id=$1',[ids.branchA]);
  await db.query('UPDATE public.organization_members SET is_active=false WHERE organization_id=$1 AND user_id=$2',[org,ids.users.owner]);
  expect(await eligible(ids.users.owner,ids.branchA)).toBe(false);
 });
 it('grants only the boolean review endpoint to authenticated sessions, not anonymous users',async()=>{
  const r=(await db.query<{auth:boolean;anon:boolean}>("SELECT has_function_privilege('authenticated','public.can_review_fiscal_period(uuid)','EXECUTE') auth,has_function_privilege('anon','public.can_review_fiscal_period(uuid)','EXECUTE') anon")).rows[0];
  expect(r).toEqual({auth:true,anon:false});
 });
});
