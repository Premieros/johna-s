import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { canImpersonate, runAs, seedRlsFixture, type RlsIds } from './rls';

const dbUrl = getDbUrl();

describe.skipIf(!dbUrl)('treasury historical close window evidence', () => {
  let client: pg.Client;
  let ids: RlsIds;
  let impersonation = false;
  const dates = [40,39,38,37,36,35,34,33].map(days => new Date(Date.now() - days * 86400000).toISOString().slice(0,10));
  const reportSql = 'SELECT public.get_branch_treasury_final_closes($1::uuid,$2::int) AS result';
  const movementId = randomUUID();
  const priorId = randomUUID();
  let originalCloses: unknown;
  let originalTransfers: unknown;

  beforeAll(async () => {
    client = openDb(dbUrl!);
    await client.connect();
    await client.query('BEGIN');
    ids = await seedRlsFixture(client);
    impersonation = await canImpersonate(client);
    if (!impersonation) return;
    await client.query(`UPDATE public.roles SET permissions = permissions || '["reports.view"]'::jsonb
      WHERE role='cashier'`);
    await client.query(`UPDATE public.roles SET permissions =
      (permissions - 'shifts.day_close' - 'shifts.report.shift') || '["reports.view","history.unlimited"]'::jsonb
      WHERE role='branch_manager'`);
    const source = async (branch: string, day: string, cash: number, mode: string | null, kind: 'normal'|'prestart'|'mislabeled'|'early'|'missing') => {
      const target = await client.query<{ws: string; we: string; saved: string}>(`
        SELECT ((($1::date + CASE WHEN $2='mislabeled' THEN -2 ELSE 0 END)::timestamp + interval '8 hour') AT TIME ZONE 'Africa/Cairo')::text AS ws,
               ((($1::date + CASE WHEN $2='mislabeled' THEN -1 ELSE 1 END)::timestamp + interval '3 hour') AT TIME ZONE 'Africa/Cairo')::text AS we,
               ((($1::date + CASE WHEN $2='mislabeled' THEN -1 WHEN $2 IN ('prestart','early') THEN 0 ELSE 1 END)::timestamp
                  + CASE WHEN $2='prestart' THEN interval '7 hour' WHEN $2='early' THEN interval '9 hour' ELSE interval '3 hour' END) AT TIME ZONE 'Africa/Cairo')::text AS saved`,[day,kind]);
      // ISO timestamp strings, not dates converted using browser local timezone.
      const times = target.rows[0];
      const snapshot: Record<string,unknown> = {success:true,net_sales:cash,gross_sales:cash+10,expenses:2,cash_purchases:0,cash_expenses:0,cash_after_outflows:cash,payment_methods:[{method:'card',sales_total:5}]};
      // Missing cash-sales evidence is distinct from a recorded zero. One malformed
      // historical source cannot silently become zero in the all-source aggregate.
      if (kind !== 'missing') snapshot.cash_sales = cash;
      if (mode) snapshot.business_day_mode = mode;
      if (kind !== 'missing') {
        snapshot.window_start = new Date(times.ws).toISOString();
        snapshot.window_end = new Date(times.we).toISOString();
      }
      await client.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
        VALUES($1,$2::date,'closed',$3::timestamptz,$3::timestamptz,$4::jsonb)`,[branch,day,times.saved,JSON.stringify(snapshot)]);
    };
    await source(ids.branchA,dates[0],100,'fixed_time','normal');
    await source(ids.branchA,dates[1],-30,'fixed_time','normal');
    await source(ids.branchA,dates[2],0,'fixed_time','prestart');
    await source(ids.branchA,dates[3],15,'fixed_time','mislabeled');
    await source(ids.branchA,dates[4],-5,'fixed_time','normal');
    await source(ids.branchA,dates[5],22,null,'prestart');
    await source(ids.branchA,dates[6],19,'fixed_time','early');
    await source(ids.branchA,dates[7],3,'fixed_time','missing');
    await source(ids.branchB,dates[0],-10,'fixed_time','normal');
    const cashId = (await client.query<{id:string}>(`SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_id=$2`,[ids.branchA,ids.coaCashA])).rows[0].id;
    const mainId = (await client.query<{id:string}>(`SELECT id FROM public.treasury_accounts
      WHERE scope='organization' AND account_type='cash'
        AND organization_id=(SELECT organization_id FROM public.branches WHERE id=$1)
      ORDER BY is_primary DESC,id LIMIT 1`,[ids.branchA])).rows[0].id;
    await client.query(`INSERT INTO public.treasury_transactions(id,branch_id,transaction_type,from_account_id,to_account_id,amount,reference_number,created_at)
      VALUES ($1,$3,'transfer',$4,$5,500,'QA-WINDOW-PRIOR',($6::date::timestamp AT TIME ZONE 'Africa/Cairo')+interval '10 hours'),
             ($2,$3,'transfer',$4,$5,20,'QA-WINDOW-CURRENT',($7::date::timestamp AT TIME ZONE 'Africa/Cairo')+interval '10 hours')`,[priorId,movementId,ids.branchA,cashId,mainId,dates[0],dates[2]]);
    await client.query(`INSERT INTO private.treasury_close_prior_period_transfers(transfer_id,branch_id,period_start,period_end,review_note)
      VALUES($1,$2,$3::date-10,$3::date-1,'Synthetic prior-period fixture')`,[priorId,ids.branchA,dates[0]]);
    originalCloses = (await client.query(`SELECT business_date,closed_at,created_at,report_snapshot FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date`,[ids.branchA])).rows;
    originalTransfers = (await client.query(`SELECT id,amount,reference_number,created_at FROM public.treasury_transactions WHERE id IN($1,$2) ORDER BY id`,[priorId,movementId])).rows;
  });

  afterAll(async () => {
    if (!client) return;
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  });

  it('marks only proven fixed-time contradictions, preserves original numbers, and carries uncertainty past the first bad close', async (ctx) => {
    if (!impersonation) return ctx.skip();
    const read = await runAs(client,ids.users.branch_manager,reportSql,[ids.branchA,365]);
    expect(read.error).toBeUndefined();
    const result=read.rows[0].result as {success:boolean;rows:Array<Record<string,unknown>>;totals:Record<string,unknown>};
    expect(result.success).toBe(true);
    const c=(i:number)=>result.rows.find(r=>r.business_date===dates[i]&&r.kind==='close');
    expect(c(0)).toMatchObject({cash_opening:0,cash_closing:100,close_window_review_reason:null,close_window_after_review:false});
    expect(c(1)).toMatchObject({cash_after_outflows:-30,cash_closing:70,close_window_review_reason:null,close_window_after_review:false});
    expect(c(2)).toMatchObject({cash_after_outflows:0,cash_closing:70,close_window_review_reason:'FINALIZED_BEFORE_WINDOW_START',close_window_before_review:false,close_window_after_review:true});
    expect(c(3)).toMatchObject({cash_after_outflows:15,cash_opening:50,cash_closing:65,close_window_review_reason:'WINDOW_BEFORE_BUSINESS_DATE',close_window_before_review:true,close_window_after_review:true});
    expect(c(4)).toMatchObject({cash_after_outflows:-5,cash_closing:60,close_window_review_reason:null,close_window_after_review:true});
    for (const i of [5,6,7]) expect(c(i)).toMatchObject({close_window_review_reason:null,close_window_after_review:true});
    expect(result.rows.find(r=>r.id===priorId)).toMatchObject({prior_period:true,transfer_amount:500,cash_effect:0,close_window_review_reason:null,close_window_after_review:false});
    expect(result.rows.find(r=>r.id===movementId)).toMatchObject({prior_period:false,transfer_amount:20,cash_effect:-20,cash_closing:50,close_window_review_reason:null,close_window_after_review:true});
    expect(result.totals).toMatchObject({cash:104,card:40,bank:40,close_window_review_count:2,prior_period_count:1,cash_review_count:0});
    expect(c(0)).toMatchObject({gross_sales:110,cash_sales:100,expenses:2});
    expect(c(2)).toMatchObject({gross_sales:10,cash_sales:0,expenses:2});
    expect(c(7)).toMatchObject({gross_sales:13,cash_sales:null,expenses:2});
    expect(result.rows.find(r=>r.id===movementId)).toMatchObject({gross_sales:null,cash_sales:null,expenses:null});
    expect(result.totals).toMatchObject({gross_sales:204,net_sales:124,cash_sales:null,expenses:16,cash_expenses:0,cash_purchases:0,cash_after_outflows:124,cash_transfer_effect:-20,bank_transfer_effect:0});
    const limited=await runAs(client,ids.users.branch_manager,reportSql,[ids.branchA,1]);
    expect(limited.rows[0].result).toMatchObject({totals:result.totals,rows:[{close_window_before_review:true,close_window_after_review:true}]});
    const closeReportSql='SELECT public.get_branch_treasury_final_close_report($1::uuid,$2::uuid) AS r';
    const closeReportArgs=[ids.branchA,c(2)?.daily_close_id];
    // Viewing treasury history is not the same as permission to open the
    // saved shift/day report. Preserve and exercise that independent guard.
    const missingShiftReportPermission=await runAs(client,ids.users.branch_manager,closeReportSql,closeReportArgs);
    expect(missingShiftReportPermission.error).toBeUndefined();
    expect(missingShiftReportPermission.rows[0].r).toMatchObject({success:false,error:'NOT_ALLOWED'});
    await client.query(`UPDATE public.roles SET permissions=permissions || '["shifts.report.shift"]'::jsonb WHERE role='branch_manager'`);
    const exact=await runAs(client,ids.users.branch_manager,closeReportSql,closeReportArgs);
    expect(exact.error).toBeUndefined();
    expect(exact.rows[0].r).toMatchObject({success:true,snapshot:true,cash_after_outflows:0,business_day_mode:'fixed_time'});
    const wrongCloseBranch=await runAs(client,ids.users.branch_manager,closeReportSql,[ids.branchB,c(2)?.daily_close_id]);
    expect(wrongCloseBranch.rows[0].r).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
    const denied=await runAs(client,ids.users.cashier,reportSql,[ids.branchA,365]);
    expect(denied.rows[0].result).toMatchObject({success:false,error:'HISTORY_PERMISSION_DENIED'});
    const wrong=await runAs(client,ids.users.branch_manager,reportSql,[ids.branchB,365]);
    expect(wrong.rows[0].result).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
    expect((await client.query(`SELECT business_date,closed_at,created_at,report_snapshot FROM public.daily_closes WHERE branch_id=$1 ORDER BY business_date`,[ids.branchA])).rows).toEqual(originalCloses);
    expect((await client.query(`SELECT id,amount,reference_number,created_at FROM public.treasury_transactions WHERE id IN($1,$2) ORDER BY id`,[priorId,movementId])).rows).toEqual(originalTransfers);
  });
});
