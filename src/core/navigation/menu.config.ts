import type { Permission } from '@/lib/permissions';
import type { TranslationKey } from '@/lib/i18n';
import { APP_ROUTES, reportScreenRoute, type AppRoute } from './routes';
import { BASIC_REPORTS } from '@/features/reporting/reportWorkspace';

export type MenuGroup = 'main' | 'catalog' | 'operations' | 'warehouse' | 'inventory' | 'purchasing' | 'people' | 'finance' | 'reports' | 'admin' | 'preferences' | 'platform';
export type MenuIcon =
  | 'dashboard' | 'pos' | 'products' | 'pricing' | 'productModifiers' | 'categories' | 'components' | 'rawMaterials' | 'recipes' | 'inventory' | 'warehouses' | 'transfers'
  | 'inventoryLedger' | 'stockCounts' | 'inventoryBatches' | 'stockValuation' | 'lowStockAlerts' | 'inventoryUnits' | 'wasteCenter' | 'kitchenDisplay' | 'kitchenStations' | 'costingCenter' | 'branches' | 'purchases' | 'customers' | 'suppliers' | 'expenses'
  | 'accounts' | 'payments' | 'journal' | 'treasury' | 'reconciliation' | 'financialReports' | 'sales' | 'shifts' | 'reports' | 'users' | 'auditLog' | 'settings' | 'superAdmin' | 'importExport';

export interface MenuItemConfig {
  id: string;
  route: AppRoute;
  icon: MenuIcon;
  labelKey: TranslationKey;
  label?: { ar: string; en: string };
  permission?: Permission;
  permissionsAny?: Permission[];
  permissionsAll?: Permission[];
  hideWhenAllowed?: Permission;
  group: MenuGroup;
  superAdminOnly?: boolean;
  ownerOnly?: boolean;
}

export const MENU_GROUPS: Record<MenuGroup, { ar: string; en: string }> = {
  main: { ar: 'الرئيسية', en: 'Main' },
  operations: { ar: 'البيع والتشغيل', en: 'Sales & Operations' },
  catalog: { ar: 'المنتجات والمكونات', en: 'Products & Components' },
  warehouse: { ar: 'المخازن', en: 'Warehouses' },
  inventory: { ar: 'المخزون', en: 'Inventory' },
  purchasing: { ar: 'المشتريات', en: 'Purchasing' },
  people: { ar: 'الأطراف', en: 'Parties' },
  finance: { ar: 'المالية', en: 'Finance' },
  reports: { ar: 'التقارير', en: 'Reports' },
  admin: { ar: 'الإدارة', en: 'Administration' },
  preferences: { ar: 'الإعدادات', en: 'Settings' },
  platform: { ar: 'إدارة المنصة', en: 'Platform Administration' },
};

// Both consumption entries render the same material report. Keep the old
// URL valid, but offer only its canonical link in discovery.
export const REPORT_NAVIGATION_ALIASES = new Set(['sales_materials']);

export const MENU_ITEMS: MenuItemConfig[] = [
  { id: 'dashboard', route: APP_ROUTES.dashboard, icon: 'dashboard', labelKey: 'dashboard', permission: 'dashboard.view', group: 'main' },
  { id: 'pos', route: APP_ROUTES.pos, icon: 'pos', labelKey: 'pos', permission: 'pos.view', group: 'operations' },
  { id: 'floor-plan', route: APP_ROUTES.floorPlan, icon: 'pos', labelKey: 'orders', label: { ar: 'الطاولات والطلبات النشطة', en: 'Tables & Active Orders' }, permission: 'floor_plan.view', group: 'operations' },
  { id: 'kitchen-display', route: APP_ROUTES.kitchenDisplay, icon: 'kitchenDisplay', labelKey: 'kitchenDisplay', permission: 'pos.kds_view', group: 'operations' },
  { id: 'inventory', route: APP_ROUTES.inventory, icon: 'inventory', labelKey: 'inventory', permission: 'inventory.view', group: 'inventory' },
  { id: 'warehouses', route: APP_ROUTES.warehouses, icon: 'warehouses', labelKey: 'warehouses', permission: 'warehouses.view', group: 'warehouse' },
  { id: 'transfers', route: APP_ROUTES.transfers, icon: 'transfers', labelKey: 'transfers', label: { ar: 'التحويلات المخزنية', en: 'Stock Transfers' }, permission: 'inventory.view', group: 'warehouse' },
  { id: 'inventory-ledger', route: APP_ROUTES.inventoryLedger, icon: 'inventoryLedger', labelKey: 'inventory', label: { ar: 'حركة المخزون', en: 'Inventory Ledger' }, permission: 'inventory.ledger.view', group: 'inventory' },
  { id: 'stock-counts', route: APP_ROUTES.stockCounts, icon: 'stockCounts', labelKey: 'inventory', label: { ar: 'الجرد المخزني', en: 'Stock Counts' }, permission: 'inventory.view', group: 'inventory' },
  { id: 'raw-stock', route: APP_ROUTES.rawStock, icon: 'inventory', labelKey: 'rawMaterials', label: { ar: 'أرصدة الخامات وتسويتها', en: 'Raw Material Stock & Adjustments' }, permission: 'raw_materials.view', group: 'inventory' },
  { id: 'raw-batches', route: APP_ROUTES.rawBatches, icon: 'inventoryBatches', labelKey: 'rawMaterials', label: { ar: 'دفعات الخامات', en: 'Raw Material Batches' }, permission: 'raw_materials.view', group: 'inventory', hideWhenAllowed: 'inventory.view' },
  { id: 'inventory-batches', route: APP_ROUTES.inventoryBatches, icon: 'inventoryBatches', labelKey: 'inventory', label: { ar: 'دفعات الخامات', en: 'Raw Material Batches' }, permission: 'inventory.view', group: 'inventory' },
  { id: 'stock-valuation', route: APP_ROUTES.stockValuation, icon: 'stockValuation', labelKey: 'inventory', label: { ar: 'تقييم المخزون', en: 'Stock Valuation' }, permission: 'inventory.ledger.view', group: 'inventory' },
  { id: 'raw-stock-health', route: APP_ROUTES.rawStockHealth, icon: 'inventoryLedger', labelKey: 'inventory', label: { ar: 'تغطية الخامات وحركتها', en: 'Raw Material Stock Health' }, permission: 'inventory.view', permissionsAll: ['inventory.ledger.view', 'history.unlimited'], group: 'inventory' },
  { id: 'low-stock-alerts', route: APP_ROUTES.lowStockAlerts, icon: 'lowStockAlerts', labelKey: 'inventory', label: { ar: 'تنبيهات نقص المخزون', en: 'Low Stock Alerts' }, permission: 'inventory.view', group: 'inventory' },
  { id: 'purchases', route: APP_ROUTES.purchases, icon: 'purchases', labelKey: 'purchases', permission: 'purchases.view', group: 'purchasing' },
  { id: 'purchase-requests', route: APP_ROUTES.purchaseRequests, icon: 'purchases', labelKey: 'purchases', label: { ar: 'طلبات الشراء', en: 'Purchase Requests' }, permission: 'purchases.requests', group: 'purchasing' },
  { id: 'rfqs', route: APP_ROUTES.rfqs, icon: 'purchases', labelKey: 'purchases', label: { ar: 'عروض الأسعار', en: 'RFQs & Quotations' }, permission: 'purchases.rfq', group: 'purchasing' },
  { id: 'receiving', route: APP_ROUTES.receiving, icon: 'purchases', labelKey: 'purchases', label: { ar: 'المشتريات بانتظار الاستلام', en: 'Purchases Awaiting Receipt' }, permission: 'purchases.receiving', group: 'purchasing' },
  { id: 'purchase-receipts', route: APP_ROUTES.purchaseReceipts, icon: 'purchases', labelKey: 'receipts', label: { ar: 'سجل الاستلام', en: 'Purchase Receipts' }, permission: 'purchases.receiving', group: 'purchasing' },
  { id: 'supplier-evaluation', route: APP_ROUTES.supplierEvaluation, icon: 'suppliers', labelKey: 'supplierEvaluation', label: { ar: 'تقييم الموردين', en: 'Supplier Evaluation' }, permission: 'purchases.receiving', group: 'purchasing' },
  { id: 'waste-center', route: APP_ROUTES.wasteCenter, icon: 'wasteCenter', labelKey: 'wasteCenter', permission: 'waste.view', group: 'inventory' },
  { id: 'products', route: APP_ROUTES.products, icon: 'products', labelKey: 'products', permission: 'products.view', group: 'catalog' },
  { id: 'product-setup', route: APP_ROUTES.productSetup, icon: 'products', labelKey: 'products', label: { ar: 'إعداد منتج جديد', en: 'New Product Setup' }, permission: 'products.create', group: 'catalog' },
  { id: 'pricing', route: APP_ROUTES.pricing, icon: 'pricing', labelKey: 'products', label: { ar: 'تسعير المنتجات', en: 'Product Pricing' }, permission: 'products.view', group: 'catalog' },
  { id: 'pricing-raw', route: APP_ROUTES.pricingRaw, icon: 'pricing', labelKey: 'rawMaterials', label: { ar: 'تسعير الخامات', en: 'Raw Material Pricing' }, permission: 'products.view', group: 'catalog', permissionsAll: ['raw_materials.view'] },
  { id: 'pricing-manufactured', route: APP_ROUTES.pricingManufactured, icon: 'pricing', labelKey: 'products', label: { ar: 'تسعير الوحدات المصنعة', en: 'Manufactured Unit Pricing' }, permission: 'products.view', group: 'catalog', permissionsAll: ['raw_materials.view'] },
  { id: 'product-modifiers', route: APP_ROUTES.productModifiers, icon: 'productModifiers', labelKey: 'products', label: { ar: 'مجموعات الإضافات', en: 'Modifier Groups' }, permission: 'products.modifiers.manage', group: 'catalog' },
  { id: 'product-modifier-options', route: APP_ROUTES.productModifierOptions, icon: 'productModifiers', labelKey: 'products', label: { ar: 'الخيارات', en: 'Modifier Options' }, permission: 'products.modifiers.manage', group: 'catalog' },
  { id: 'raw-materials', route: APP_ROUTES.rawMaterials, icon: 'rawMaterials', labelKey: 'rawMaterials', permission: 'raw_materials.view', group: 'catalog' },
  { id: 'categories', route: APP_ROUTES.categories, icon: 'categories', labelKey: 'categories', permission: 'categories.view', group: 'catalog' },
  { id: 'inventory-units', route: APP_ROUTES.inventoryUnits, icon: 'inventoryUnits', labelKey: 'inventoryUnits', label: { ar: 'مجموعات المكونات', en: 'Component Groups' }, permission: 'raw_materials.view', group: 'catalog' },
  { id: 'branches', route: APP_ROUTES.branches, icon: 'branches', labelKey: 'branches', permission: 'branches.manage', group: 'admin' },
  { id: 'import-export', route: APP_ROUTES.importExport, icon: 'importExport', labelKey: 'importExport', label: { ar: 'استيراد البيانات', en: 'Import Data' }, permission: 'settings.manage', group: 'admin' },
  { id: 'export-data', route: APP_ROUTES.exportData, icon: 'importExport', labelKey: 'importExport', label: { ar: 'تصدير البيانات', en: 'Export Data' }, permission: 'settings.manage', group: 'admin' },
  { id: 'excel-templates', route: APP_ROUTES.excelTemplates, icon: 'importExport', labelKey: 'importExport', label: { ar: 'قوالب إكسل', en: 'Excel Templates' }, permission: 'settings.manage', group: 'admin' },
  { id: 'import-export-history', route: APP_ROUTES.importExportHistory, icon: 'importExport', labelKey: 'importExport', label: { ar: 'سجل الاستيراد والتصدير', en: 'Import & Export History' }, permission: 'settings.manage', group: 'admin' },
  { id: 'customers', route: APP_ROUTES.customers, icon: 'customers', labelKey: 'customers', permission: 'customers.view', group: 'people' },
  { id: 'suppliers', route: APP_ROUTES.suppliers, icon: 'suppliers', labelKey: 'suppliers', permission: 'suppliers.view', group: 'purchasing' },
  { id: 'expenses', route: APP_ROUTES.expenses, icon: 'expenses', labelKey: 'expenses', permission: 'expenses.view', group: 'finance' },
  { id: 'costing-center', route: APP_ROUTES.costingCenter, icon: 'costingCenter', labelKey: 'costingCenter', permission: 'reports.costing', group: 'finance' },
  { id: 'accounts', route: APP_ROUTES.accounts, icon: 'accounts', labelKey: 'chartOfAccounts', permission: 'accounts.view', group: 'finance' },
  { id: 'employee-receivables', route: APP_ROUTES.employeeReceivables, icon: 'customers', labelKey: 'customers', label: { ar: 'ذمم الموظفين', en: 'Employee Receivables' }, permission: 'accounts.view', group: 'finance' },
  { id: 'payments', route: APP_ROUTES.payments, icon: 'payments', labelKey: 'customerPayments', permission: 'accounts.view', group: 'finance' },
  { id: 'supplier-payments', route: APP_ROUTES.supplierPayments, icon: 'payments', labelKey: 'supplierPayments', label: { ar: 'مدفوعات الموردين', en: 'Supplier Payments' }, permission: 'accounts.view', group: 'finance' },
  { id: 'journal', route: APP_ROUTES.journal, icon: 'journal', labelKey: 'journalEntries', permission: 'accounts.view', group: 'finance' },
  { id: 'treasury', route: APP_ROUTES.treasury, icon: 'treasury', labelKey: 'treasury', permission: 'accounts.view', group: 'finance' },
  { id: 'reconciliation', route: APP_ROUTES.reconciliation, icon: 'reconciliation', labelKey: 'bankReconciliation', permission: 'accounts.view', group: 'finance' },
  { id: 'sales', route: APP_ROUTES.sales, icon: 'sales', labelKey: 'salesInvoices', permission: 'sales.view', group: 'operations' },
  { id: 'shifts', route: APP_ROUTES.shifts, icon: 'shifts', labelKey: 'shifts', permission: 'shifts.view', group: 'operations' },
  { id: 'super-admin', route: APP_ROUTES.superAdmin, icon: 'superAdmin', labelKey: 'superAdmin', label: { ar: 'المنظمات', en: 'Organizations' }, permission: 'settings.manage', group: 'platform', superAdminOnly: true },
  { id: 'super-support', route: APP_ROUTES.superSupport, icon: 'superAdmin', labelKey: 'superAdmin', label: { ar: 'دعم العملاء', en: 'Customer Support' }, permission: 'settings.manage', group: 'platform', superAdminOnly: true },
  { id: 'super-controls', route: APP_ROUTES.superControls, icon: 'superAdmin', labelKey: 'superAdmin', label: { ar: 'التحكم في المنصة', en: 'Platform Controls' }, permission: 'settings.manage', group: 'platform', superAdminOnly: true },
  { id: 'super-branches', route: APP_ROUTES.superBranches, icon: 'superAdmin', labelKey: 'superAdmin', label: { ar: 'إعدادات الفروع العامة', en: 'Platform Branch Settings' }, permission: 'settings.manage', group: 'platform', superAdminOnly: true },
  { id: 'super-roles', route: APP_ROUTES.superRoles, icon: 'superAdmin', labelKey: 'superAdmin', label: { ar: 'مصفوفة الصلاحيات العامة', en: 'Platform Role Matrix' }, permission: 'settings.manage', group: 'platform', superAdminOnly: true },
  { id: 'super-users', route: APP_ROUTES.superUsers, icon: 'superAdmin', labelKey: 'superAdmin', label: { ar: 'مستخدمو المنصة', en: 'Platform Users' }, permission: 'settings.manage', group: 'platform', superAdminOnly: true },
  { id: 'super-audit', route: APP_ROUTES.superAudit, icon: 'superAdmin', labelKey: 'superAdmin', label: { ar: 'تدقيق المنصة', en: 'Platform Audit Logs' }, permission: 'settings.manage', group: 'platform', superAdminOnly: true },
  { id: 'super-health', route: APP_ROUTES.superHealth, icon: 'superAdmin', labelKey: 'superAdmin', label: { ar: 'تشخيص المنصة', en: 'Platform Diagnostics' }, permission: 'settings.manage', group: 'platform', superAdminOnly: true },
  { id: 'users', route: APP_ROUTES.users, icon: 'users', labelKey: 'users', permission: 'users.view', group: 'admin' },
  { id: 'permissions', route: APP_ROUTES.permissions, icon: 'users', labelKey: 'settings', label: { ar: 'الصلاحيات والأدوار', en: 'Roles & Permissions' }, permission: 'roles.permissions.manage', group: 'admin' },
  { id: 'approvals', route: APP_ROUTES.approvals, icon: 'settings', labelKey: 'settings', label: { ar: 'مركز الموافقات', en: 'Approval Center' }, permission: 'approvals.review', group: 'admin' },
  { id: 'kitchen-stations', route: APP_ROUTES.kitchenStations, icon: 'kitchenStations', labelKey: 'kitchenStations', permission: 'settings.manage', group: 'admin' },
  { id: 'audit-log', route: APP_ROUTES.auditLog, icon: 'auditLog', labelKey: 'auditLog', permission: 'audit.view', group: 'admin' },
  { id: 'settings', route: APP_ROUTES.settings, icon: 'settings', labelKey: 'settings', label: { ar: 'بيانات الفرع والطباعة', en: 'Branch Profile & Receipts' }, permission: 'settings.manage', group: 'preferences' },
  { id: 'system-health', route: APP_ROUTES.systemHealth, icon: 'settings', labelKey: 'settings', label: { ar: 'صحة النظام', en: 'System Health' }, permission: 'settings.manage', group: 'admin' },
  { id: 'costing-period', route: APP_ROUTES.costingPeriod, icon: 'costingCenter', labelKey: 'costingCenter', label: { ar: 'تكلفة فترة', en: 'Period Cost' }, permission: 'reports.costing', group: 'finance' },
  { id: 'costing-raw-prices', route: APP_ROUTES.costingRawPrices, icon: 'costingCenter', labelKey: 'costingCenter', label: { ar: 'أسعار الخامات المعتمدة', en: 'Approved Raw Material Prices' }, permission: 'reports.costing', group: 'finance' },
  { id: 'costing-valuation', route: APP_ROUTES.costingValuation, icon: 'costingCenter', labelKey: 'costingCenter', label: { ar: 'قيمة المخزون بآخر سعر', en: 'Inventory at Latest Price' }, permission: 'reports.costing', group: 'finance' },
  { id: 'costing-order-margin', route: APP_ROUTES.costingOrders, icon: 'costingCenter', labelKey: 'costingCenter', label: { ar: 'هامش ربح الطلبات', en: 'Order Margin' }, permission: 'reports.costing', group: 'finance' },
  { id: 'costing-supplier-impact', route: APP_ROUTES.costingSupplier, icon: 'costingCenter', labelKey: 'costingCenter', label: { ar: 'أثر المورد', en: 'Supplier Impact' }, permission: 'reports.costing', group: 'finance' },
  { id: 'settings-tax', route: APP_ROUTES.settingsTaxes, icon: 'settings', labelKey: 'settings', label: { ar: 'الضريبة', en: 'Tax' }, permission: 'settings.manage', group: 'preferences' },
  { id: 'settings-online-pricing', route: APP_ROUTES.settingsOnlinePrices, icon: 'settings', labelKey: 'settings', label: { ar: 'أسعار الأونلاين', en: 'Online Pricing' }, permission: 'settings.manage', group: 'preferences' },
  { id: 'settings-business-day', route: APP_ROUTES.settingsBusinessDay, icon: 'settings', labelKey: 'settings', label: { ar: 'اليوم المالي والورديات', en: 'Business Day & Shifts' }, permission: 'settings.manage', group: 'preferences' },
  { id: 'settings-branch-staff', route: APP_ROUTES.settingsBranchStaff, icon: 'settings', labelKey: 'settings', label: { ar: 'طاقم عمل الفرع', en: 'Branch Staff' }, permission: 'settings.manage', group: 'preferences' },
  { id: 'settings-appearance', route: APP_ROUTES.settingsAppearance, icon: 'settings', labelKey: 'settings', label: { ar: 'المظهر والثيم', en: 'Appearance & Theme' }, permission: 'settings.manage', group: 'preferences' },
  { id: 'settings-language', route: APP_ROUTES.settingsLanguage, icon: 'settings', labelKey: 'settings', label: { ar: 'اللغة والتوطين', en: 'Language' }, permission: 'settings.manage', group: 'preferences' },
  ...BASIC_REPORTS.flatMap((report) => report.views.filter((view) => !REPORT_NAVIGATION_ALIASES.has(view.key)).map((view): MenuItemConfig => ({
    id: `report-${view.key}`,
    route: reportScreenRoute(view.key),
    icon: view.financial ? 'financialReports' : 'reports',
    labelKey: 'reports',
    label: view.key === 'sales' ? { ar: 'تقرير المبيعات: الفواتير', en: 'Sales Report: Invoices' } : { ar: view.ar, en: view.en },
    permissionsAny: ['reports.view', 'reports.financial'],
    permissionsAll: view.permissions as Permission[],
    group: 'reports',
  }))),
];
