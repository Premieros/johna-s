/**
 * Native QA ONLY. Tests the proposed branch cash-anchor authority predicate
 * against existing canonical identities/permissions/RLS. No public endpoint,
 * new grant, live owner confirmation, balance mutation or period close.
 */
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,seedRlsFixture,type RlsIds} from './rls';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const permissionSet=['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage'];

describe.skipIf(!local)('future confirmed-cash owner authority: canonical read-only evidence',()=>{
 let client:pg.Client,ids:RlsIds,available=false,orgA='',cashA='',cashB='';
 beforeAll(async()=>{
  client=openDb(url!);await client.connect();await client.query('BEGIN');
  ids=await seedRlsFixture(client);available=await canImpersonate(client);
  if(!available)return;
  orgA=(await client.query<{organization_id:string}>('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  const cash=async (branch:string)=>(await client.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[branch])).rows[0].id;
  cashA=await cash(ids.branchA);cashB=await cash(ids.branchB);
  // Synthetic role prerequisites only; never grant permissions in a real project.
  await client.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','branch_manager','super_admin')",[JSON.stringify(permissionSet)]);
 },30000);
 afterAll(async()=>{if(client){await client.query('ROLLBACK').catch(()=>{});await client.end();}});
 async function authority(actor:string,branch:string,account:string){
  const result=await runAs(client,actor,`SELECT (
   EXISTS(SELECT 1 FROM public.users u JOIN public.branches primary_branch ON primary_branch.id=u.branch_id
    JOIN public.branches target_branch ON target_branch.id=$1
    WHERE u.id=auth.uid() AND u.is_active AND u.role='owner' AND primary_branch.organization_id=target_branch.organization_id)
   AND EXISTS(SELECT 1 FROM public.branches b JOIN public.organization_members m ON m.organization_id=b.organization_id
    WHERE b.id=$1 AND m.user_id=auth.uid() AND m.is_active AND m.membership_role='owner')
   AND EXISTS(SELECT 1 FROM public.treasury_accounts a JOIN public.branches b ON b.id=$1
    WHERE a.id=$2 AND a.branch_id=b.id AND a.organization_id=b.organization_id AND a.scope='branch' AND a.kind='branch_cash' AND a.account_type='cash' AND a.is_active)
   AND public.user_may_access_branch($1)
   AND public.can_permission('accounts.view')
   AND public.can_permission('reports.financial')
   AND public.can_permission('history.unlimited')
   AND public.can_permission('accounting.reconciliation.manage')
  ) AS authorized`,[branch,account]);
  expect(result.error).toBeUndefined();
  return result.rows[0].authorized;
 }
 it('actual active owner membership and branch rights are jointly required',async ctx=>{
  if(!available)return ctx.skip();
  expect(await authority(ids.users.owner,ids.branchA,cashA)).toBe(true);
  // Same profile label is owner in A, but only a membership in B.
  expect(await authority(ids.users.owner,ids.branchB,cashB)).toBe(false);
  expect(await authority(ids.users.branch_manager,ids.branchA,cashA)).toBe(false);
  expect(await authority(ids.users.super_admin,ids.branchA,cashA)).toBe(false);
  expect(await authority(ids.users.owner,ids.branchA,cashB)).toBe(false);
  expect(await authority(ids.users.owner,ids.branchA,ids.treasuryBankA)).toBe(false);
 });
 it('does not turn owner membership into independent action permission',async ctx=>{
  if(!available)return ctx.skip();
  await client.query("UPDATE public.roles SET permissions=permissions-'accounting.reconciliation.manage' WHERE role='owner'");
  expect(await authority(ids.users.owner,ids.branchA,cashA)).toBe(false);
  await client.query("UPDATE public.roles SET permissions=permissions||'[\"accounting.reconciliation.manage\"]'::jsonb WHERE role='owner'");
 });
 it('a deactivated owner membership cannot authorize a new anchor',async ctx=>{
  if(!available)return ctx.skip();
  await client.query('UPDATE public.organization_members SET is_active=false WHERE organization_id=$1 AND user_id=$2',[orgA,ids.users.owner]);
  expect(await authority(ids.users.owner,ids.branchA,cashA)).toBe(false);
 });
});
