import { supabase, pos as posApi } from '@/api';
import { getReportPermissionVersion } from '@/lib/reportRequestCache';
import type { Branch, Customer, DiningTable, Order, OrderItem, Product } from '@/lib/types';
import type { OrderKitchenSend, PosRealtimeData } from '../types';

export const EMPTY_POS_REALTIME: PosRealtimeData = {
  orders: [],
  tables: [],
  orderItems: [],
  kitchenSends: [],
  watchedOrderIds: [],
};

type PosOrderOperatorLabel = {
  order_id: string;
  cashier_id: string | null;
  operator_name: string | null;
};

type ActiveOrderSnapshotRow = Order & {
  order_items?: OrderItem[] | null;
  order_kitchen_sends?: OrderKitchenSend[] | null;
};

type WorkspaceOrderItemRow = OrderItem & {
  product?: Product | null;
};

type WorkspaceOrderRow = Order & {
  order_items?: WorkspaceOrderItemRow[] | null;
};

const OPERATOR_LABEL_CACHE_TTL_MS = 15_000;

type OperatorLabelCacheEntry = {
  scope: string;
  signature: string;
  fetchedAt: number;
  labels: PosOrderOperatorLabel[];
};

const operatorLabelCache = new Map<string, OperatorLabelCacheEntry>();
let lastLabelScope: string | null = null;

function activeOrderOperatorSignature(rows: ActiveOrderSnapshotRow[]): string {
  return rows
    .map((row) => `${row.id}:${row.cashier_id ?? ''}`)
    .sort()
    .join('|');
}

// Session claims are used only for local cache partitioning, never to grant
// access. The existing RPC and its RLS still authorize each server read.
// No raw bearer token is retained in the cache or logged.
async function currentLabelIdentity() {
  try {
    const { data: { session }, error } = await supabase.auth.getSession();
    if (error || !session?.user?.id || !session.access_token ||
        (session.expires_at !== undefined && session.expires_at * 1000 <= Date.now())) return null;
    const userId = session.user.id;
    let sessionId: string | null = null;
    try {
      const part = session.access_token.split('.')[1];
      const claims: unknown = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
      if (claims && typeof claims === 'object' && 'sub' in claims && claims.sub === userId &&
          'session_id' in claims && typeof claims.session_id === 'string' && claims.session_id.length <= 128 && claims.session_id) {
        sessionId = claims.session_id;
      }
    } catch { /* Unrecognized claim format: use RPC but never cache. */ }
    const permissionVersion = getReportPermissionVersion();
    return { userId, sessionId, permissionVersion, token: session.access_token,
      scope: sessionId ? JSON.stringify([userId, sessionId, permissionVersion]) : null };
  } catch {
    return null;
  }
}

async function getOperatorLabels(branchId: string, rows: ActiveOrderSnapshotRow[]): Promise<PosOrderOperatorLabel[]> {
  if (!rows.length) return [];
  const identity = await currentLabelIdentity();
  const scope = identity?.scope ?? null;
  if (!scope || scope !== lastLabelScope) {
    operatorLabelCache.clear();
    lastLabelScope = scope;
  }
  if (!identity) return [];
  const signature = activeOrderOperatorSignature(rows);
  const now = Date.now();
  const cached = operatorLabelCache.get(branchId);
  if (scope && cached && cached.scope === scope && cached.signature === signature && now - cached.fetchedAt < OPERATOR_LABEL_CACHE_TTL_MS) {
    return cached.labels;
  }

  try {
    const operatorRes = await supabase.rpc('get_pos_order_operator_labels', { p_branch_id: branchId });
    if (operatorRes.error || !Array.isArray(operatorRes.data)) return [];
    const current = await currentLabelIdentity();
    // Never publish an old session's response after a user or permission
    // change. Without a session claim, compare only transient token values.
    if (!current || current.userId !== identity.userId ||
        current.permissionVersion !== identity.permissionVersion ||
        (scope ? current.scope !== scope : current.token !== identity.token)) return [];
    const labels = operatorRes.data as PosOrderOperatorLabel[];
    if (scope && lastLabelScope === scope) operatorLabelCache.set(branchId, { scope, signature, fetchedAt: now, labels });
    return labels;
  } catch {
    // Labels are optional. Do not lose a valid order/table snapshot, cache
    // failure as an empty result, or retry the failure automatically.
    return [];
  }
}


type PosOrderAccessResult = {
  success?: boolean;
  error?: string;
  order_id?: string;
  branch_id?: string;
  cashier_id?: string | null;
  managed_other?: boolean;
};

export type MyActiveTableOrderResolution = {
  success?: boolean;
  error?: string;
  resumable?: boolean;
  order_id?: string;
};

export async function fetchActiveOrders(branchId: string): Promise<PosRealtimeData> {
  const [tRes, oRes] = await Promise.all([
    supabase.from('dining_tables').select('*').eq('branch_id', branchId).eq('is_active', true).order('name'),
    supabase.from('orders')
      .select('*, order_items!order_items_order_id_fkey(*), order_kitchen_sends!order_kitchen_sends_order_id_fkey(*)')
      .eq('branch_id', branchId)
      .in('status', ['open', 'held'])
      .order('created_at', { ascending: false }),
  ]);
  // Preserve the last good live snapshot on a failed refresh. A timeout is not
  // an empty floor plan, and must not trigger additional operator-label reads.
  if (tRes.error) throw tRes.error;
  if (oRes.error) throw oRes.error;
  const tables = (tRes.data as DiningTable[]) || [];
  const snapshotRows = (oRes.data as ActiveOrderSnapshotRow[] | null) || [];
  // Tables are already fetched above. Reuse that response instead of repeating
  // the table join and its RLS checks for every open order. Inactive tables can
  // still have open orders, so hydrate only missing references in one scoped read.
  const tableById = new Map(tables.map((table) => [table.id, table]));
  const missingTableIds = [...new Set(snapshotRows.map((order) => order.table_id)
    .filter((id): id is string => !!id && !tableById.has(id)))];
  if (missingTableIds.length) {
    const missingTables = await supabase.from('dining_tables').select('*')
      .eq('branch_id', branchId).in('id', missingTableIds);
    if (missingTables.error) throw missingTables.error;
    for (const table of (missingTables.data as DiningTable[] | null) || []) tableById.set(table.id, table);
  }
  // Do not broaden public.users RLS just to show occupied-table ownership.
  // Reuse a narrowly scoped label snapshot only while the active order/cashier
  // identity set is unchanged, and refresh it after a very short TTL.
  const operatorLabels = await getOperatorLabels(branchId, snapshotRows);
  const operatorByOrder = new Map(operatorLabels.map((row) => [row.order_id, row]));
  const watchedOrderIds = snapshotRows.map((order) => order.id);

  let orderItems = snapshotRows.flatMap((order) => order.order_items || []);
  let kitchenSends = snapshotRows.flatMap((order) => order.order_kitchen_sends || []);
  const effectiveOrderIds = new Set(
    orderItems
      .filter((item) => Number(item.quantity || 0) > 0)
      .map((item) => item.order_id),
  );

  const orders = snapshotRows
    .filter((order) => effectiveOrderIds.has(order.id))
    .map((order) => {
      const { order_items: _orderItems, order_kitchen_sends: _kitchenSends, ...orderFields } = order;
      const baseOrder = { ...orderFields, table: order.table_id ? tableById.get(order.table_id) : undefined };
      void _orderItems;
      void _kitchenSends;
      const label = operatorByOrder.get(order.id);
      if (!label?.cashier_id) return baseOrder as Order;
      return {
        ...baseOrder,
        cashier: {
          id: label.cashier_id,
          full_name: label.operator_name,
          email: null,
        },
      } satisfies Order;
    });

  orderItems = orderItems.filter((item) => effectiveOrderIds.has(item.order_id));
  kitchenSends = kitchenSends.filter((send) => effectiveOrderIds.has(send.order_id));

  return { orders, tables, orderItems, kitchenSends, watchedOrderIds };
}

export async function fetchOrderForWorkspace(orderId: string): Promise<{ order: Order | null; items: OrderItem[]; products: Product[] }> {
  // Opening an order is a server-authorized operation. Branch visibility alone
  // is intentionally not enough because the floor plan may show other users'
  // occupied tables without granting access to their operational workspace.
  const { data: accessData, error: accessError } = await supabase.rpc('authorize_pos_order_access', {
    p_order_id: orderId,
  });
  if (accessError) throw accessError;
  const access = (accessData as PosOrderAccessResult | null) || null;
  if (!access?.success) {
    // One bounded, RLS-filtered status read only for an unavailable-order
    // response. Never hydrate a closed order or override an authorization denial.
    if (access?.error === 'ORDER_NOT_FOUND') {
      const { data: ended, error: statusError } = await supabase.from('orders')
        .select('status').eq('id', orderId).maybeSingle();
      if (!statusError && ended?.status === 'completed') throw new Error('ORDER_CLOSED');
      if (!statusError && ended?.status === 'cancelled') throw new Error('ORDER_CANCELLED');
    }
    throw new Error(access?.error || 'ORDER_OPERATOR_REQUIRED');
  }

  const { data: o, error: orderError } = await supabase
    .from('orders')
    .select('*, table:dining_tables(*), order_items!order_items_order_id_fkey(*, product:products!order_items_product_id_fkey(*))')
    .eq('id', orderId)
    .maybeSingle();
  if (orderError) throw orderError;

  const row = (o as WorkspaceOrderRow | null) || null;
  if (!row) return { order: null, items: [], products: [] };
  // The order may close between authorization and the payload read.
  if (row.status === 'completed') throw new Error('ORDER_CLOSED');
  if (row.status === 'cancelled') throw new Error('ORDER_CANCELLED');

  const embeddedItems = row.order_items || [];
  const productsById = new Map<string, Product>();
  const itemRows = embeddedItems.map((item) => {
    if (item.product?.id) productsById.set(item.product.id, item.product);
    const { product: _product, ...baseItem } = item;
    void _product;
    return baseItem as OrderItem;
  });
  const { order_items: _orderItems, ...baseOrder } = row;
  void _orderItems;

  return {
    order: baseOrder as Order,
    items: itemRows,
    products: Array.from(productsById.values()),
  };
}

export async function resolveMyActiveTableOrder(tableId: string): Promise<MyActiveTableOrderResolution> {
  const { data, error } = await supabase.rpc('resolve_my_active_table_order', { p_table_id: tableId });
  if (error) return { success: false, error: error.message, resumable: false };
  return (data as MyActiveTableOrderResolution | null) || { success: false, error: 'TABLE_BUSY', resumable: false };
}

export async function fetchBranches(): Promise<Branch[]> {
  const { data } = await supabase.from('branches').select('*').eq('is_active', true).order('name');
  return (data as Branch[]) || [];
}

export async function fetchCustomers(branchId: string): Promise<Customer[]> {
  let q = supabase.from('customers').select('*');
  if (branchId) q = q.eq('branch_id', branchId);
  const { data } = await q.order('name');
  return (data as Customer[]) || [];
}

export async function fetchActiveShift(branchId: string): Promise<{ id: string; expected: number; opened_at: string; opening_amount: number } | null> {
  const { data } = await posApi.getActiveShift({ p_branch_id: branchId });
  const res = data as unknown as { success?: boolean; open?: boolean; shift?: { id: string; expected: number; opened_at: string; opening_amount: number } } | null;
  return res?.open ? (res.shift ?? null) : null;
}
