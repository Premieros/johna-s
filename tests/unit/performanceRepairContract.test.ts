import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

describe('performance repair contracts', () => {
  it('keeps POS startup free from catalog-wide inventory/recipe preflight scans', () => {
    const workspace = read('src/features/pos/pages/PosWorkspacePage.tsx');

    expect(workspace).not.toContain("supabase.rpc('get_pos_product_sellability'");
    expect(workspace).not.toContain("supabase.rpc('get_pos_product_availability'");
    expect(workspace).not.toContain("from('product_components')");
    expect(workspace).not.toContain('onInventoryChanged:');
    expect(workspace).not.toContain('receiptSaleId && effectiveBranch');
    expect(workspace).toContain('authoritative inventory deduction point');
  });

  it('keeps the legacy sellability RPC definition available for non-POS compatibility during staged retirement', () => {
    const migration = read('supabase/migrations/20260921153000_pos_sellability_configuration_validation.sql');

    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.pos_product_configuration_error');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.get_pos_product_sellability');
    expect(migration).toContain('public.user_may_access_branch(p_branch_id)');
  });

  it('removes the dashboard activity subscription and reuses its existing sales snapshot', () => {
    const dashboard = read('src/features/dashboard/pages/DashboardDataPage.tsx');
    expect(dashboard).not.toContain('DashboardStandbyBar');
    expect(dashboard).not.toContain("audit_log");
    expect(dashboard).toContain('loadDashboardSalesSnapshot');
    expect(dashboard.match(/<DashboardSalesChart /g)).toHaveLength(1);
  });

  it('keeps active-order snapshot nested so items and kitchen sends do not fan out into separate reads', () => {
    const service = read('src/features/pos/services/posOrders.ts');

    expect(service).toContain("order_items!order_items_order_id_fkey(*)");
    expect(service).toContain("order_kitchen_sends!order_kitchen_sends_order_id_fkey(*)");
    expect(service).not.toContain("supabase.from('order_items').select('*').in('order_id', ids)");
    expect(service).not.toContain("supabase.from('order_kitchen_sends').select('*').in('order_id', ids)");
  });

  it('coalesces realtime POS snapshot bursts and keeps a trailing refresh', () => {
    const realtime = read('src/features/pos/hooks/usePosRealtime.ts');

    expect(realtime).toContain('const inFlightRef = useRef(false);');
    expect(realtime).toContain('const trailingRefreshRef = useRef(false);');
    expect(realtime).toContain('const loadCyclePromiseRef = useRef<Promise<void> | null>(null);');
    expect(realtime).toContain('const eventRefreshTimerRef = useRef<number | null>(null);');
    expect(realtime).toContain('if (inFlightRef.current && loadCyclePromiseRef.current)');
    expect(realtime).toContain('return loadCyclePromiseRef.current;');
    expect(realtime).toContain('setState(emptyState(scope));');
    expect(realtime).toContain('state.scope === scope ? state : emptyState(scope)');
    expect(realtime).toContain('eventRefreshTimerRef.current = window.setTimeout');
    expect(realtime).toContain('SNAPSHOT_REFRESH_MIN_INTERVAL_MS');
    expect(realtime).toContain('while (targetScope.branchId && isCurrent(targetScope, targetGeneration))');
  });
});
