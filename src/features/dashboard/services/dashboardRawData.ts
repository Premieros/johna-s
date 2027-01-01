import { reporting, supabase } from '@/api';

async function requireLegacyDashboardScope(branchId: string | null) {
  const result = await reporting.assertLegacyReportScope({ p_branch_id: branchId, p_kind: 'operational' });
  if (result.error || result.data !== true) throw result.error || new Error('FISCAL_DASHBOARD_SCOPE_UNAVAILABLE');
}

// A failed read is unavailable, never a successful empty dataset.
async function readRows(query: PromiseLike<{ data: unknown[] | null; error: unknown }>) {
  try {
    const result = await query;
    const failed = Boolean(result.error);
    return { data: failed ? [] : result.data || [], failed,
      errorMessage: failed ? (result.error as { message?: string }).message || 'READ_FAILED' : null };
  } catch {
    return { data: [], failed: true, errorMessage: 'READ_FAILED' };
  }
}


export async function loadDashboardFallbackSales(params: {
  branchId: string | null;
  currentFrom: string;
  currentTo: string;
  previousFrom: string;
  previousTo: string;
}): Promise<{
  currentRows: unknown[];
  previousRows: unknown[];
  itemRows: unknown[];
  currentErrorMessage: string | null;
  previousErrorMessage: string | null;
  itemErrorMessage: string | null;
}> {
  await requireLegacyDashboardScope(params.branchId);
  const fields = 'id,invoice_number,total,paid_amount,payment_method,status,branch_id,created_at,order_type,refunded_amount,discount_amount,branch:branches(name,name_en)';
  const previousFields = 'id,total,paid_amount,payment_method,branch_id,created_at,refunded_amount,discount_amount';

  let currentQuery = supabase
    .from('sales')
    .select(fields)
    .gte('created_at', params.currentFrom)
    .lte('created_at', params.currentTo)
    .order('created_at', { ascending: false })
    .limit(5000);
  let previousQuery = supabase
    .from('sales')
    .select(previousFields)
    .gte('created_at', params.previousFrom)
    .lte('created_at', params.previousTo)
    .order('created_at', { ascending: false })
    .limit(5000);

  if (params.branchId) {
    currentQuery = currentQuery.eq('branch_id', params.branchId);
    previousQuery = previousQuery.eq('branch_id', params.branchId);
  }

  const [currentResult, previousResult] = await Promise.all([readRows(currentQuery), readRows(previousQuery)]);
  const currentRows = currentResult.data;
  const previousRows = previousResult.data;

  let itemRows: unknown[] = [];
  let itemErrorMessage: string | null = null;
  if (currentRows.length) {
    let itemQuery = supabase
      .from('sale_items')
      .select('quantity,refunded_quantity,product:products(name),sale:sales!inner(created_at,branch_id)')
      .gte('sale.created_at', params.currentFrom)
      .lte('sale.created_at', params.currentTo)
      .limit(5000);
    if (params.branchId) itemQuery = itemQuery.eq('sale.branch_id', params.branchId);
    const itemResult = await readRows(itemQuery);
    itemRows = itemResult.data;
    itemErrorMessage = itemResult.errorMessage;
  }

  return {
    currentRows,
    previousRows,
    itemRows,
    currentErrorMessage: currentResult.errorMessage,
    previousErrorMessage: previousResult.errorMessage,
    itemErrorMessage,
  };
}

export async function loadDashboardStockRows(params: {
  enabled: boolean;
  branchId: string | null;
}): Promise<{
  rawMasters: unknown[];
  rawBalances: unknown[];
  unitMasters: unknown[];
  unitBatches: unknown[];
  failed: boolean;
}> {
  if (!params.enabled) {
    return { rawMasters: [], rawBalances: [], unitMasters: [], unitBatches: [], failed: true };
  }

  await requireLegacyDashboardScope(params.branchId);
  let rawMasterQuery = supabase.from('raw_materials').select('id,branch_id,name,min_stock,is_active').eq('is_active', true);
  let rawBalanceQuery = supabase.from('raw_material_inventory').select('raw_material_id,branch_id,quantity');
  let unitMasterQuery = supabase.from('inventory_units').select('id,branch_id,name,min_stock,low_stock_threshold,is_active').eq('is_active', true);
  let unitBatchQuery = supabase.from('inventory_unit_batches').select('unit_id,branch_id,quantity');

  if (params.branchId) {
    rawMasterQuery = rawMasterQuery.eq('branch_id', params.branchId);
    rawBalanceQuery = rawBalanceQuery.eq('branch_id', params.branchId);
    unitMasterQuery = unitMasterQuery.eq('branch_id', params.branchId);
    unitBatchQuery = unitBatchQuery.eq('branch_id', params.branchId);
  }

  const [rawMastersResult, rawBalancesResult, unitMastersResult, unitBatchesResult] = await Promise.all([
    readRows(rawMasterQuery),
    readRows(rawBalanceQuery),
    readRows(unitMasterQuery),
    readRows(unitBatchQuery),
  ]);

  return {
    rawMasters: rawMastersResult.data || [],
    rawBalances: rawBalancesResult.data || [],
    unitMasters: unitMastersResult.data || [],
    unitBatches: unitBatchesResult.data || [],
    failed: Boolean(rawMastersResult.failed || rawBalancesResult.failed || unitMastersResult.failed || unitBatchesResult.failed),
  };
}

export async function loadDashboardOpsRows(params: {
  branchId: string | null;
  fromIso: string;
  fromDate: string;
  toIso: string;
  toDate: string;
  includePos: boolean;
  includePurchases: boolean;
  includeExpenses: boolean;
}): Promise<{
  orders: unknown[];
  ordersFailed: boolean;
  purchasesFailed: boolean;
  expensesFailed: boolean;
  purchases: Record<string, unknown>[];
  expenses: Record<string, unknown>[];
}> {
  if (params.includePos || params.includePurchases || params.includeExpenses) await requireLegacyDashboardScope(params.branchId);
  const orderPromise = params.includePos
    ? (() => {
        let query = supabase
          .from('orders')
          .select('id,status,order_type,table_id,branch_id,total,order_items!order_items_order_id_fkey(quantity)')
          .in('status', ['open', 'held'])
          .limit(5000);
        if (params.branchId) query = query.eq('branch_id', params.branchId);
        return query;
      })()
    : Promise.resolve({ data: [], error: null });

  const purchasePromise = params.includePurchases
    ? (() => {
        let query = supabase
          .from('purchases')
          .select('total,returned_amount,branch_id,created_at')
          .gte('created_at', params.fromIso)
          .lte('created_at', params.toIso);
        if (params.branchId) query = query.eq('branch_id', params.branchId);
        return query;
      })()
    : Promise.resolve({ data: [], error: null });

  const expensePromise = params.includeExpenses
    ? (() => {
        let query = supabase
          .from('expenses')
          .select('amount,branch_id,expense_date,status')
          .gte('expense_date', params.fromDate)
          .lte('expense_date', params.toDate)
          .neq('status', 'voided');
        if (params.branchId) query = query.eq('branch_id', params.branchId);
        return query;
      })()
    : Promise.resolve({ data: [], error: null });

  const [ordersResult, purchasesResult, expensesResult] = await Promise.all([
    readRows(orderPromise),
    readRows(purchasePromise),
    readRows(expensePromise),
  ]);

  return {
    orders: ordersResult.data || [],
    ordersFailed: ordersResult.failed,
    purchasesFailed: purchasesResult.failed,
    expensesFailed: expensesResult.failed,
    purchases: (purchasesResult.data || []) as Record<string, unknown>[],
    expenses: (expensesResult.data || []) as Record<string, unknown>[],
  };
}
