import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('actual authenticated late-observed original close archive',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='';
 beforeAll(async()=>{db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','accounting.treasury.transfer','shifts.report.shift','shifts.day_close'])]);
 });
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('copies all observed original rows and uncovered dates, never creates a pre-cutoff capture or opening',async()=>{
  if(!available)return;
  const start='2020-12-29',end='2020-12-31';
  async function saved(day:string,closed:string,ws:string,we:string){
   return (await db.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot)
    VALUES($1,$2,'closed',$3,$3,jsonb_build_object('success',true,'business_day_mode','fixed_time','window_start',$4::text,'window_end',$5::text,'cash_after_outflows',0,'cash_sales',0,'cash_expenses',0,'cash_purchases',0,'payment_methods','[]'::jsonb)) RETURNING id`,[ids.branchA,day,closed,ws,we])).rows[0].id;
  }
  const first=await saved(start,'2020-12-30T01:01:00+02:00','2020-12-29T07:00:00+02:00','2020-12-30T01:00:00+02:00');
  const last=await saved(end,'2020-12-31T23:00:00+02:00','2020-12-31T07:00:00+02:00','2021-01-01T01:00:00+02:00');
  const original=(await db.query("SELECT id,md5(to_jsonb(c)::text) digest,to_jsonb(c) row FROM public.daily_closes c WHERE id=ANY($1::uuid[]) ORDER BY business_date",[ [first,last] ])).rows;
  const request=randomUUID();const call='SELECT public.prepare_fiscal_late_observed_archive($1,$2,$3,$4) r';
  const args=[ids.branchA,start,end,request];
  const unauthorized=await runAs(db,ids.users.cashier_b,call,args);
  expect(unauthorized.rows[0]?.r).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  const admin=await runAs(db,ids.users.super_admin,call,args);
  expect(admin.rows[0]?.r).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  const result=await runAsPersist(db,ids.users.owner,call,args);const archive=result.rows[0]?.r as {archive_reference:string;source_digest:string};
  expect(result.error).toBeUndefined();
  expect(archive,JSON.stringify(archive)).toMatchObject({success:true,archive_class:'late_observed_saved_closes',ready:false,pre_cutoff_capture:false,
   historically_certified:false,archive_complete_certified:false,whole_holdings_assessed:false,owner_confirmation_available:false,opening_applied:false,receipt_created:false,
   period_start:start,through_date:end,summary:{branch_count:1,expected_days:3,recorded_consistent:1,saved_unverified:0,saved_conflicting:1,missing_saved_close:1,terminal_consistent_branches:0}});
  expect(archive.archive_reference).toBeTruthy();expect(archive.source_digest).toMatch(/^[0-9a-f]{32}$/);
  expect(archive).not.toHaveProperty('original_row');expect(archive).not.toHaveProperty('sources');expect(JSON.stringify(archive)).not.toContain(first);expect(JSON.stringify(archive)).not.toContain(last);
  const pins=(await db.query("SELECT business_date::text business_date,source_status,source_id,source_digest,original_row FROM private.fiscal_late_observed_close WHERE archive_id=$1 ORDER BY business_date",[archive.archive_reference])).rows;
  expect(pins).toEqual([
   {business_date:start,source_status:'recorded_consistent',source_id:first,source_digest:original[0].digest,original_row:original[0].row},
   {business_date:'2020-12-30',source_status:'missing',source_id:null,source_digest:null,original_row:null},
   {business_date:end,source_status:'saved_conflicting',source_id:last,source_digest:original[1].digest,original_row:original[1].row}
  ]);
  expect((await runAs(db,ids.users.owner,call,args)).rows[0]?.r).toEqual(archive);
  expect((await runAs(db,ids.users.owner,call,[ids.branchA,'2020-12-30',end,request])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_REQUEST_CONFLICT'});
  expect((await runAs(db,ids.users.owner,call,[ids.branchB,start,end,request])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_prospective_capture WHERE organization_id=$1",[org])).rows[0].n).toBe(0);
  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1",[org])).rows[0].n).toBe(0);
  expect((await db.query("SELECT id,md5(to_jsonb(c)::text) digest,to_jsonb(c) row FROM public.daily_closes c WHERE id=ANY($1::uuid[]) ORDER BY business_date",[[first,last]])).rows).toEqual(original);
  expect((await runAs(db,ids.users.owner,'SELECT original_row FROM private.fiscal_late_observed_close')).error).toMatch(/permission denied/);
  await db.query('SAVEPOINT immutable_late_archive');try{
   await expect(db.query("UPDATE private.fiscal_late_observed_close SET original_row='{}' WHERE archive_id=$1 AND source_id=$2",[archive.archive_reference,first])).rejects.toThrow();
  }finally{await db.query('ROLLBACK TO SAVEPOINT immutable_late_archive');await db.query('RELEASE SAVEPOINT immutable_late_archive');}
 });
});
