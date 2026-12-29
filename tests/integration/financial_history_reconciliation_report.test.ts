import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { canImpersonate, runAs, seedRlsFixture, type RlsIds } from './rls';

const dbUrl = getDbUrl();

describe.skipIf(!dbUrl)('reconciliation report historical sales visibility', () => {
  let client: pg.Client;
  let ids: RlsIds;
  let impersonation = false;

  beforeAll(async () => {
    client = openDb(dbUrl!);
    await client.connect();
    await client.query('BEGIN');
    ids = await seedRlsFixture(client);
    impersonation = await canImpersonate(client);
    if (!impersonation) return;

    // Grant the SAME reporting capability to both users. Only the dedicated
    // history permission may explain the historical difference.
    await client.query(`
      UPDATE public.roles
      SET permissions = permissions || '["reports.costing","reports.view","reports.financial","shifts.report.shift","settings.manage"]'::jsonb
      WHERE role = 'cashier'
    `);
    await client.query(`
      UPDATE public.roles
      SET permissions = permissions || '["reports.costing","reports.view","reports.financial","shifts.report.shift","settings.manage","history.unlimited"]'::jsonb
      WHERE role = 'branch_manager'
    `);
    await client.query(`
      UPDATE private.financial_visibility_settings
      SET recent_days = 3, historical_percent = 0
      WHERE singleton = true
    `);

    for (const [label, days] of [['OLD', 30], ['RECENT', 1]] as const) {
      const saleId = randomUUID();
      await client.query(
        `INSERT INTO public.sales
          (id,invoice_number,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,
           paid_amount,payment_method,status,created_at)
         VALUES ($1,$2,$3,$4,100,0,0,100,100,'cash','completed',
                 now() - ($5::int * interval '1 day'))`,
        [saleId, `HISTORY-RPC-${label}-${saleId.slice(0,8)}`, ids.branchA, ids.whA, days],
      );
    }
  });

  afterAll(async () => {
    if (!client) return;
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  });

  it('excludes hidden historical sales from net_sales while retaining all recent sales', async (ctx) => {
    if (!impersonation) return ctx.skip();
    const query = `SELECT public.get_sales_component_reconciliation_report(
      $1::uuid, (current_date - interval '35 days')::date, (current_date + interval '1 day')::date
    ) AS result`;
    const limited = await runAs(client, ids.users.cashier, query, [ids.branchA]);
    const unlimited = await runAs(client, ids.users.branch_manager, query, [ids.branchA]);

    expect(limited.error).toBeUndefined();
    expect(unlimited.error).toBeUndefined();
    expect(Number((limited.rows[0].result as {summary: {net_sales: number}}).summary.net_sales)).toBe(100);
    expect(Number((unlimited.rows[0].result as {summary: {net_sales: number}}).summary.net_sales)).toBe(200);
  });

  it('limits settlement and financial reconciliation totals to visible sales', async (ctx) => {
    if (!impersonation) return ctx.skip();
    const from = new Date(Date.now() - 35 * 86400000).toISOString();
    const to = new Date(Date.now() + 86400000).toISOString();
    const paymentSql = `SELECT public.get_sales_by_payment_report(
      $1::uuid,$2::timestamptz,$3::timestamptz
    ) AS result`;
    const financeSql = `SELECT public.get_financial_reconciliation_report(
      $1::uuid,$2::timestamptz,$3::timestamptz
    ) AS result`;

    for (const sql of [paymentSql, financeSql]) {
      const limited = await runAs(client, ids.users.cashier, sql, [ids.branchA, from, to]);
      const unlimited = await runAs(client, ids.users.branch_manager, sql, [ids.branchA, from, to]);
      expect(limited.error).toBeUndefined();
      expect(unlimited.error).toBeUndefined();
      const limitedResult = limited.rows[0].result as {success: boolean; summary: {invoice_count: number; net_sales?: number; sales_total?: number}};
      const fullResult = unlimited.rows[0].result as typeof limitedResult;
      expect(limitedResult.success).toBe(true);
      expect(fullResult.success).toBe(true);
      // The shared RLS fixture also contains a zero-value recent sale.
      // Compare the incremental visible sale rather than fixed base counts.
      expect(fullResult.summary.invoice_count - limitedResult.summary.invoice_count).toBe(1);
      const limitedSales = limitedResult.summary.net_sales ?? limitedResult.summary.sales_total;
      const fullSales = fullResult.summary.net_sales ?? fullResult.summary.sales_total;
      expect(Number(limitedSales)).toBe(100);
      expect(Number(fullSales)).toBe(200);
    }
  });

  it('prevents direct reads of old closed-day snapshots', async (ctx) => {
    if (!impersonation) return ctx.skip();
    const oldDate = new Date(Date.now() - 30 * 86400000).toISOString().slice(0,10);
    const recentDate = new Date().toISOString().slice(0,10);
    await client.query(
      `INSERT INTO public.daily_closes (branch_id,business_date,report_snapshot)
       VALUES ($1,$2::date,'{"net_sales":99999}'::jsonb),
              ($1,$3::date,'{"net_sales":100}'::jsonb)`,
      [ids.branchA, oldDate, recentDate],
    );
    const sql = `SELECT business_date::text FROM public.daily_closes
      WHERE branch_id=$1 ORDER BY business_date`;
    const limited = await runAs(client, ids.users.cashier, sql, [ids.branchA]);
    const unlimited = await runAs(client, ids.users.branch_manager, sql, [ids.branchA]);
    expect(limited.error).toBeUndefined();
    expect(unlimited.error).toBeUndefined();
    expect(limited.rows).toHaveLength(1);
    expect(unlimited.rows).toHaveLength(2);

    const denied = await runAs(client, ids.users.cashier,
      'SELECT public.get_day_closing_report($1::uuid,$2::date) AS result',
      [ids.branchA, oldDate]);
    expect(denied.error).toBeUndefined();
    expect(denied.rows[0].result).toMatchObject({
      success: false, error: 'HISTORY_PERMISSION_DENIED',
    });
  });

  it('does not provide full older shift summaries to limited users', async (ctx) => {
    if (!impersonation) return ctx.skip();
    await client.query(
      `UPDATE public.shifts SET opened_at=now()-interval '30 days'
       WHERE id=$1`, [ids.shiftA],
    );
    const denied = await runAs(client, ids.users.cashier,
      'SELECT public.get_shift_closing_report($1::uuid) AS result',
      [ids.shiftA]);
    expect(denied.error).toBeUndefined();
    expect(denied.rows[0].result).toMatchObject({
      success: false, error: 'HISTORY_PERMISSION_DENIED',
    });
  });

  it('limits the branch activity sales count and value for history-limited settings managers', async (ctx) => {
    if (!impersonation) return ctx.skip();
    const from = new Date(Date.now() - 30.5 * 86400000).toISOString();
    const to = new Date(Date.now() + 60000).toISOString();
    const sql = `SELECT public.get_branch_activity_snapshot(
      $1::timestamptz,$2::timestamptz,$3::uuid
    ) AS result`;
    const limited = await runAs(client, ids.users.cashier, sql, [from,to,ids.branchA]);
    const unlimited = await runAs(client, ids.users.branch_manager, sql, [from,to,ids.branchA]);
    expect(limited.error).toBeUndefined();
    expect(unlimited.error).toBeUndefined();
    const limitedResult = limited.rows[0].result as {success:boolean;branches:Array<{completed_sales_count:number;completed_sales_value:number}>};
    const fullResult = unlimited.rows[0].result as typeof limitedResult;
    expect(limitedResult.success).toBe(true);
    expect(fullResult.success).toBe(true);
    expect(Number(limitedResult.branches[0].completed_sales_value)).toBe(100);
    expect(Number(fullResult.branches[0].completed_sales_value)).toBe(200);
    expect(fullResult.branches[0].completed_sales_count - limitedResult.branches[0].completed_sales_count).toBe(1);
  });

  it('denies whole-history treasury financial reconciliation without history.unlimited', async (ctx) => {
    if (!impersonation) return ctx.skip();
    const denied = await runAs(client, ids.users.cashier,
      'SELECT public.get_branch_treasury_day_close_reconciliation($1::uuid, 30) AS result',
      [ids.branchA]);
    expect(denied.error).toBeUndefined();
    expect(denied.rows[0].result).toMatchObject({
      success: false, error: 'HISTORY_PERMISSION_DENIED',
    });
  });

  it('carries only recorded closed cash once, separates card, ignores open days and preserves history guards', async (ctx) => {
    if (!impersonation) return ctx.skip();
    const dates = [45,44,43,42].map(days => new Date(Date.now() - days * 86400000).toISOString().slice(0,10));
    await client.query(`INSERT INTO public.daily_closes(branch_id,business_date,status,report_snapshot)
      VALUES ($1,$3::date,'closed','{"success":true,"net_sales":15000,"cash_purchases":1000,"cash_expenses":1000,"cash_after_outflows":11000,"payment_methods":[{"method":"card","sales_total":2000}]}'),
      ($1,$4::date,'closed','{"success":true,"net_sales":2000,"cash_purchases":500,"cash_expenses":200,"cash_after_outflows":1000,"payment_methods":[{"method":"card","sales_total":300},{"method":"transfer","sales_total":800},{"method":"credit","sales_total":900}]}'),
      ($2,$3::date,'closed','{"cash_after_outflows":88888,"payment_methods":[]}')`, [ids.branchA,ids.branchB,...dates.slice(0,2)]);
    await client.query(`UPDATE public.daily_closes SET report_snapshot=report_snapshot || jsonb_build_object(
      'window_start',(business_date::timestamp AT TIME ZONE 'Africa/Cairo'),
      'window_end',((business_date+1)::timestamp AT TIME ZONE 'Africa/Cairo')+interval '3 hours',
      'shift_count',2
    ) WHERE branch_id=$1 AND business_date IN ($2::date,$3::date)`,[ids.branchA,dates[0],dates[1]]);
    const cashAccount = (await client.query<{id:string}>('SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_id=$2',[ids.branchA,ids.coaCashA])).rows[0].id;
    await client.query(`INSERT INTO public.treasury_transactions(branch_id,transaction_type,from_account_id,to_account_id,amount,reference_number,created_at)
      VALUES ($1,'transfer',$2,$3,12000,'QA-CARRY-TRANSFER',($4::date::timestamp AT TIME ZONE 'Africa/Cairo') + interval '22 hours')`,[ids.branchA,cashAccount,ids.treasuryBankA,dates[1]]);
    await client.query(`INSERT INTO public.treasury_transactions(branch_id,transaction_type,from_account_id,to_account_id,amount,reference_number,created_at)
      VALUES ($1,'transfer',$2,$3,99999,'QA-BEFORE-FIRST-CLOSE',($4::date::timestamp AT TIME ZONE 'Africa/Cairo') - interval '1 hour'),
             ($1,'deposit',NULL,$2,99999,'QA-UNRELATED-DEPOSIT',($4::date::timestamp AT TIME ZONE 'Africa/Cairo') + interval '1 hour')`,[ids.branchA,cashAccount,ids.treasuryBankA,dates[0]]);
    const sql = 'SELECT public.get_branch_treasury_final_closes($1::uuid, $2) AS result';
    const data = await runAs(client, ids.users.branch_manager, sql, [ids.branchA,365]);
    expect(data.error).toBeUndefined();
    const result = data.rows[0].result as {success:boolean; rows:Array<Record<string, unknown>>; totals:Record<string,unknown>};
    expect(result.success).toBe(true);
    expect(result.rows.find(r=>r.business_date===dates[0])).toMatchObject({cash_opening:0,cash_closing:11000,cash_after_outflows:11000,card:2000});
    expect(result.rows.find(r=>r.business_date===dates[1] && r.kind==='close')).toMatchObject({cash_opening:11000,cash_closing:12000,cash_after_outflows:1000,card:300,cash_purchases:500,cash_expenses:200});
    expect(result.rows.find(r=>r.business_date===dates[1] && r.kind==='transfer')).toMatchObject({cash_opening:12000,cash_closing:0,cash_effect:-12000,bank_effect:12000,transfer_amount:12000,card:null});
    expect(result.rows.find(r=>r.business_date===dates[2])).toBeUndefined();
    expect(result.rows.some(r=>r.reference_number==='QA-BEFORE-FIRST-CLOSE'||r.reference_number==='QA-UNRELATED-DEPOSIT')).toBe(false);
    const closeId=result.rows.find(r=>r.business_date===dates[1] && r.kind==='close')!.daily_close_id;
    const exactReport=await runAs(client,ids.users.branch_manager,'SELECT public.get_branch_treasury_final_close_report($1::uuid,$2::uuid) AS result',[ids.branchA,closeId]);
    expect(exactReport.rows[0].result).toMatchObject({success:true,snapshot:true,shift_count:2,cash_after_outflows:1000});
    const paged = await runAs(client, ids.users.branch_manager, sql, [ids.branchA,1]);
    expect(paged.error).toBeUndefined();
    expect((paged.rows[0].result as typeof result).totals).toEqual(result.totals);
    expect((paged.rows[0].result as typeof result).rows).toHaveLength(1);
    const denied = await runAs(client, ids.users.cashier, sql, [ids.branchA,365]);
    expect(denied.rows[0].result).toMatchObject({success:false,error:'HISTORY_PERMISSION_DENIED'});
    const wrongBranch = await runAs(client, ids.users.branch_manager, sql, [ids.branchB,365]);
    expect(wrongBranch.rows[0].result).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
  });
  it('keeps a reviewed pre-period handover visible without reducing new closings, and flags an unreviewed overdraft', async (ctx) => {
    if (!impersonation) return ctx.skip();
    const dates = [45,44].map(days => new Date(Date.now() - days * 86400000).toISOString().slice(0,10));
    const mainId = (await client.query<{id:string}>(`SELECT id FROM public.treasury_accounts
      WHERE scope='organization' AND account_type='cash'
        AND organization_id=(SELECT organization_id FROM public.branches WHERE id=$1)
      ORDER BY is_primary DESC,id LIMIT 1`,[ids.branchA])).rows[0].id;
    const cashId = (await client.query<{id:string}>(`SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_id=$2`,[ids.branchA,ids.coaCashA])).rows[0].id;
    const priorId = randomUUID();
    const unreviewedId = randomUUID();
    await client.query(`INSERT INTO public.treasury_transactions(id,branch_id,transaction_type,from_account_id,to_account_id,amount,reference_number,created_at)
      VALUES ($1,$3,'transfer',$4,$5,25000,'QA-REVIEWED-HANDOVER',($6::date::timestamp AT TIME ZONE 'Africa/Cairo')+interval '20 hours'),
             ($2,$3,'transfer',$4,$5,1000,'QA-UNREVIEWED-HANDOVER',($7::date::timestamp AT TIME ZONE 'Africa/Cairo')+interval '23 hours')`,[priorId,unreviewedId,ids.branchA,cashId,mainId,...dates]);
    await client.query(`INSERT INTO private.treasury_close_prior_period_transfers(transfer_id,branch_id,period_start,period_end,review_note)
      VALUES($1,$2,$3::date-10,$3::date-1,'Synthetic reviewed historical handover')`,[priorId,ids.branchA,dates[0]]);
    const response=await runAs(client,ids.users.branch_manager,'SELECT public.get_branch_treasury_final_closes($1::uuid,365) AS r',[ids.branchA]);
    expect(response.error).toBeUndefined();
    const rows=(response.rows[0].r as {rows:Array<Record<string,unknown>>}).rows;
    expect(rows.find(r=>r.id===priorId)).toMatchObject({prior_period:true,transfer_amount:25000,cash_effect:0,cash_opening:11000,cash_closing:11000,cash_review_required:false});
    expect(rows.find(r=>r.id===unreviewedId)).toMatchObject({prior_period:false,transfer_amount:1000,cash_effect:-1000,cash_opening:0,cash_closing:-1000,cash_review_required:true,cash_after_review:true});
    const original=await client.query('SELECT amount FROM public.treasury_transactions WHERE id=$1',[priorId]);
    expect(Number(original.rows[0].amount)).toBe(25000);
    const noWrite=await runAs(client,ids.users.branch_manager,'SELECT transfer_id FROM private.treasury_close_prior_period_transfers WHERE branch_id=$1',[ids.branchA]);
    expect(noWrite.error).toBeDefined();
  });
  it('rejects cross-branch reconciliation reads', async (ctx) => {
    if (!impersonation) return ctx.skip();
    const result = await runAs(client, ids.users.cashier,
      `SELECT public.get_sales_component_reconciliation_report(
        $1::uuid, (current_date - interval '35 days')::date, current_date
      ) AS result`, [ids.branchB]);
    expect(result.error).toBeDefined();
  });
});
