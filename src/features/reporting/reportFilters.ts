export type ReportType =
  | 'sales'
  | 'sales_costs'
  | 'inventory_as_of'
  | 'purchases'
  | 'expenses'
  | 'profit'
  | 'inventory'
  | 'sales_by_payment'
  | 'sales_by_employee'
  | 'sales_by_station'
  | 'sales_by_product'
  | 'detailed_invoices'
  | 'component_consumption'
  | 'recipe_costs'
  | 'top_consumed_components'
  | 'top_consumed_products'
  | 'low_stock'
  | 'cashier_performance'
  | 'returns'
  | 'production_waste'
  | 'raw_material_consumption'
  | 'raw_material_current_cost'
  | 'raw_material_valuation'
  | 'raw_material_financial'
  | 'sales_component_reconciliation'
  | 'daily_closing_range'
  | 'financial_reconciliation';

export type ReportFilterKey =
  | 'raw_material'
  | 'material_category'
  | 'station'
  | 'warehouse'
  | 'cashier'
  | 'customer'
  | 'supplier'
  | 'buyer'
  | 'product'
  | 'category'
  | 'order_type'
  | 'payment_method'
  | 'table'
  | 'status';

export interface ReportFilters {
  sales_view?: string;
  purchase_view?: string;
  raw_material?: string;
  material_category?: string;
  station?: string;
  warehouse?: string;
  cashier?: string;
  customer?: string;
  supplier?: string;
  buyer?: string;
  product?: string;
  category?: string;
  order_type?: string;
  payment_method?: string;
  table?: string;
  status?: string;
}

export const REPORT_FILTER_KEYS: ReportFilterKey[] = [
  'raw_material',
  'material_category',
  'station',
  'warehouse',
  'cashier',
  'customer',
  'supplier',
  'buyer',
  'product',
  'category',
  'order_type',
  'payment_method',
  'table',
  'status',
];

export const ALL_REPORT_TYPES: ReportType[] = [
  'sales_costs', 'inventory_as_of', 'sales_by_station', 'sales', 'sales_by_payment', 'sales_by_employee', 'sales_by_product', 'detailed_invoices',
  'purchases', 'expenses', 'profit', 'inventory', 'component_consumption', 'recipe_costs',
  'top_consumed_components', 'top_consumed_products', 'low_stock',
  'cashier_performance', 'returns', 'production_waste', 'raw_material_consumption', 'raw_material_current_cost', 'raw_material_valuation', 'raw_material_financial', 'sales_component_reconciliation', 'daily_closing_range', 'financial_reconciliation',
];

export const REPORT_FILTER_DIMS: Record<ReportType, ReportFilterKey[]> = {
  sales_costs: ['station', 'category', 'product', 'cashier', 'customer', 'order_type', 'payment_method'],
  inventory_as_of: [],
  sales_by_station: ['station', 'category', 'product', 'order_type', 'cashier', 'customer', 'payment_method'],
  sales: ['order_type', 'warehouse', 'cashier', 'customer', 'product', 'category', 'payment_method', 'table', 'status'],
  sales_by_payment: ['order_type', 'warehouse', 'cashier', 'payment_method', 'status'],
  sales_by_employee: ['order_type', 'warehouse', 'cashier', 'payment_method', 'status'],
  sales_by_product: ['station', 'order_type', 'warehouse', 'cashier', 'customer', 'product', 'category', 'payment_method', 'status'],
  detailed_invoices: ['order_type', 'warehouse', 'cashier', 'customer', 'product', 'category', 'payment_method', 'table', 'status'],
  purchases: ['raw_material', 'material_category', 'supplier', 'buyer', 'warehouse', 'status'],
  expenses: ['payment_method', 'category'],
  // Accounting profit is sourced from the journal-based income statement.
  // Transaction dimensions (payment/cashier/order type) cannot be applied to
  // COGS and operating expenses without producing a misleading pseudo-profit.
  profit: [],
  inventory: ['warehouse'],
  component_consumption: ['warehouse', 'product', 'category'],
  recipe_costs: ['product', 'category'],
  top_consumed_components: ['warehouse', 'product', 'category'],
  top_consumed_products: ['order_type', 'warehouse', 'cashier', 'customer', 'product', 'category'],
  low_stock: [],
  // Canonical invoice source applies these dimensions before aggregation.
  cashier_performance: ['order_type', 'warehouse', 'cashier', 'payment_method', 'status'],
  returns: ['order_type', 'warehouse', 'cashier', 'customer', 'payment_method', 'status'],
  production_waste: ['warehouse', 'product'],
  raw_material_consumption: [],
  raw_material_current_cost: [],
  raw_material_valuation: [],
  raw_material_financial: [],
  sales_component_reconciliation: [],
  daily_closing_range: [],
  financial_reconciliation: [],
};

export const DATE_DRIVEN_REPORTS = new Set<ReportType>([
  'sales_costs', 'inventory_as_of', 'sales_by_station', 'sales', 'sales_by_payment', 'sales_by_employee', 'sales_by_product', 'detailed_invoices',
  'purchases', 'expenses', 'profit', 'component_consumption', 'top_consumed_components', 'top_consumed_products',
  'cashier_performance', 'returns', 'production_waste', 'raw_material_consumption', 'raw_material_financial', 'sales_component_reconciliation', 'daily_closing_range', 'financial_reconciliation',
]);

export const ORDER_TYPE_OPTIONS: readonly string[] = ['dine_in', 'takeaway', 'delivery', 'drive_thru', 'staff'];
export const PAYMENT_METHOD_OPTIONS: readonly string[] = ['cash', 'card', 'transfer', 'credit'];

// `returned` is the persisted state used by the current return workflow.
// Keep legacy states visible for older rows/imports.
export const SALE_STATUS_OPTIONS: readonly string[] = ['completed', 'returned', 'refunded', 'cancelled', 'pending'];

export function emptyFilters(): ReportFilters { return {}; }

export interface EqBuilder { eq(column: string, value: unknown): EqBuilder; }

export function applySalesFilters<Q extends EqBuilder>(q: Q, f: ReportFilters): Q {
  let result: Q = q;
  if (f.warehouse) result = result.eq('warehouse_id', f.warehouse) as unknown as Q;
  if (f.cashier) result = result.eq('cashier_id', f.cashier) as unknown as Q;
  if (f.customer) result = result.eq('customer_id', f.customer) as unknown as Q;
  if (f.order_type) result = result.eq('order_type', f.order_type) as unknown as Q;
  if (f.payment_method) result = result.eq('payment_method', f.payment_method) as unknown as Q;
  if (f.status) result = result.eq('status', f.status) as unknown as Q;
  if (f.table) result = result.eq('table_id', f.table) as unknown as Q;
  return result;
}

export function applySaleItemFilters<Q extends EqBuilder>(q: Q, f: ReportFilters): Q {
  let result: Q = q;
  if (f.product) result = result.eq('product_id', f.product) as unknown as Q;
  if (f.category) result = result.eq('product.category_id', f.category) as unknown as Q;
  if (f.order_type) result = result.eq('sale.order_type', f.order_type) as unknown as Q;
  if (f.warehouse) result = result.eq('sale.warehouse_id', f.warehouse) as unknown as Q;
  if (f.cashier) result = result.eq('sale.cashier_id', f.cashier) as unknown as Q;
  if (f.customer) result = result.eq('sale.customer_id', f.customer) as unknown as Q;
  if (f.payment_method) result = result.eq('sale.payment_method', f.payment_method) as unknown as Q;
  if (f.status) result = result.eq('sale.status', f.status) as unknown as Q;
  return result;
}

export function applyPurchaseFilters<Q extends EqBuilder>(q: Q, f: ReportFilters): Q {
  let result: Q = q;
  if (f.supplier) result = result.eq('supplier_id', f.supplier) as unknown as Q;
  if (f.buyer) result = result.eq('buyer_id', f.buyer) as unknown as Q;
  if (f.warehouse) result = result.eq('warehouse_id', f.warehouse) as unknown as Q;
  if (f.status) result = result.eq('status', f.status) as unknown as Q;
  return result;
}

export function applyExpenseFilters<Q extends EqBuilder>(q: Q, f: ReportFilters): Q {
  let result: Q = q;
  if (f.payment_method) result = result.eq('payment_method', f.payment_method) as unknown as Q;
  if (f.category) result = result.eq('category', f.category) as unknown as Q;
  return result;
}

export function applyProductScopedFilters<Q extends EqBuilder>(q: Q, f: ReportFilters): Q {
  let result: Q = q;
  if (f.warehouse) result = result.eq('warehouse_id', f.warehouse) as unknown as Q;
  if (f.product) result = result.eq('product_id', f.product) as unknown as Q;
  if (f.category) result = result.eq('product.category_id', f.category) as unknown as Q;
  return result;
}
