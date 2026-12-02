import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { APP_ROUTES, reportScreenRoute, REPORT_SCREEN_PATTERN } from '@/core/navigation/routes';
import { BASIC_REPORTS } from '@/features/reporting/reportWorkspace';
import { MENU_ITEMS, MENU_GROUPS, REPORT_NAVIGATION_ALIASES } from '@/core/navigation/menu.config';

const root = resolve(process.cwd());
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

describe('navigation contract', () => {
  it('keeps route identifiers unique', () => {
    const routeValues = Object.values(APP_ROUTES);
    expect(new Set(routeValues).size).toBe(routeValues.length);
  });

  it('keeps menu identities unique and stable', () => {
    const ids = MENU_ITEMS.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps every menu target anchored to the canonical route map', () => {
    const canonicalRoutes = new Set<string>([...Object.values(APP_ROUTES), ...BASIC_REPORTS.flatMap((report) => report.views.map((view) => reportScreenRoute(view.key)))]);
    for (const item of MENU_ITEMS) {
      expect(canonicalRoutes.has(item.route), `${item.id} points outside APP_ROUTES`).toBe(true);
    }
  });

  it('keeps menu permissions explicit for protected navigation items', () => {
    for (const item of MENU_ITEMS) {
      if (item.superAdminOnly) continue;
      expect(item.permission || (item.permissionsAny && item.permissionsAny.length > 0), `${item.id} is missing an explicit navigation permission contract`).toBeTruthy();
    }
  });
});

describe('Phase 4 — route resolution', () => {
  it('every APP_ROUTES key maps to a non-empty path', () => {
    for (const [key, path] of Object.entries(APP_ROUTES)) {
      expect(typeof path).toBe('string');
      expect(path.length).toBeGreaterThan(0);
      expect(path.startsWith('/'), `${key} route "${path}" does not start with /`).toBe(true);
    }
  });

  it('every declared route in routes.tsx references a constant from APP_ROUTES', () => {
    const routesSource = read('src/app/routes.tsx');
    for (const key of Object.keys(APP_ROUTES)) {
      expect(routesSource, `routes.tsx missing reference to APP_ROUTES.${key}`).toContain(`APP_ROUTES.${key}`);
    }
  });

  it('no duplicate route paths across APP_ROUTES', () => {
    const paths = Object.entries(APP_ROUTES).map(([k, v]) => `${k}=${v}`);
    expect(new Set(paths).size).toBe(paths.length);
  });
});

describe('Legacy directory routes', () => {
  it('redirects obsolete center bookmarks under the original permissions', () => {
    const source = read('src/app/routes.tsx');
    for (const [previous, permission, destination] of [
      ['operationsCenter', 'dashboard.view', 'dashboard'],
      ['inventoryCenter', 'inventory.view', 'inventory'],
      ['procurementCenter', 'purchases.view', 'purchases'],
    ]) {
      expect(source).toContain(`path={APP_ROUTES.${previous}} element={<ProtectedRoute permission="${permission}"><Navigate to={APP_ROUTES.${destination}} replace />`);
      expect(MENU_ITEMS.some((item) => item.route === APP_ROUTES[previous as keyof typeof APP_ROUTES])).toBe(false);
    }
  });
});
describe('Phase 4 — retired manufacturing compatibility', () => {
  it('legacy manufacturing routes redirect to reusable component definitions', () => {
    const source = read('src/app/routes.tsx');
    expect(source).toContain('path={APP_ROUTES.manufacturingCenter} element={<Navigate to={APP_ROUTES.inventoryUnits} replace />}');
    expect(source).toContain('path={APP_ROUTES.production} element={<Navigate to={APP_ROUTES.inventoryUnits} replace />}');
    expect(source).toContain('path={APP_ROUTES.productionUnits} element={<Navigate to={APP_ROUTES.inventoryUnits} replace />}');
    expect(source).toContain('path={APP_ROUTES.recipes} element={<Navigate to={APP_ROUTES.products} replace />}');
    expect(source).not.toContain('ProductionOrdersPage');
    expect(source).not.toContain('ManufacturingCenterPage');
    expect(source).not.toContain('UnitProductionPage');
  });
});

describe('Phase 4 — feature discoverability', () => {
  it('retired recipes are not a live sidebar destination', () => {
    expect(MENU_ITEMS.find((i) => i.id === 'recipes')).toBeUndefined();
  });

  it('Inventory Units is in the sidebar menu', () => {
    const item = MENU_ITEMS.find((i) => i.id === 'inventory-units');
    expect(item).toBeDefined();
    expect(item!.route).toBe(APP_ROUTES.inventoryUnits);
    expect(item!.permission).toBe('raw_materials.view');
  });

  it('warehouse and inventory screens go directly to distinct pages', () => {
    expect(MENU_ITEMS.find((item) => item.route === APP_ROUTES.warehouses)?.group).toBe('warehouse');
    expect(MENU_ITEMS.find((item) => item.route === APP_ROUTES.stockCounts)?.group).toBe('inventory');
    expect(MENU_ITEMS.find((item) => item.route === APP_ROUTES.inventoryLedger)?.group).toBe('inventory');
  });
});

describe('Phase 4 — command palette', () => {
  it('CommandPalette component exists', () => {
    const source = read('src/components/CommandPalette.tsx');
    expect(source).toContain('CommandPalette');
    expect(source).toContain('Ctrl+K');
  });

  it('Command palette is integrated into Layout', () => {
    const source = read('src/components/Layout.tsx');
    expect(source).toContain('CommandPalette');
    expect(source).toContain('CommandPaletteTrigger');
  });

  it('Command palette derives search destinations from the canonical menu registry only', () => {
    const source = read('src/components/CommandPalette.tsx');
    expect(source).toContain("import { MENU_ITEMS } from '@/core/navigation/menu.config'");
    expect(source).toContain('MENU_ITEMS.filter');
    expect(source).not.toContain('const extras');
    expect(source).not.toContain('APP_ROUTES.');
  });

  it('Command palette respects permissions', () => {
    const source = read('src/components/CommandPalette.tsx');
    expect(source).toContain('can(item.permission)');
    expect(source).toContain('item.permissionsAny.some((permission) => can(permission))');
  });

  it('Command palette trigger is in the header', () => {
    const source = read('src/components/Layout.tsx');
    expect(source).toContain('CommandPaletteTrigger');
  });
});

describe('Phase 4 — no duplicate destinations', () => {
  it('no two MENU_ITEMS share the same route', () => {
    const routes = MENU_ITEMS.map((i) => i.route);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it('no two MENU_ITEMS share the same id', () => {
    const ids = MENU_ITEMS.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('all important screens are direct sidebar targets', () => {
    const allDiscoverable = new Set(MENU_ITEMS.map((item) => item.route));

    const criticalRoutes = [
      APP_ROUTES.dashboard,
      APP_ROUTES.pos,
      APP_ROUTES.products,
      APP_ROUTES.categories,
      APP_ROUTES.inventoryUnits,
      APP_ROUTES.inventory,
      APP_ROUTES.warehouses,
      APP_ROUTES.rawMaterials,
      APP_ROUTES.transfers,
      APP_ROUTES.inventoryLedger,
      APP_ROUTES.stockCounts,
      APP_ROUTES.inventoryBatches,
      APP_ROUTES.stockValuation,
      APP_ROUTES.lowStockAlerts,
      APP_ROUTES.purchases,
      APP_ROUTES.purchaseRequests,
      APP_ROUTES.rfqs,
      APP_ROUTES.receiving,
      APP_ROUTES.customers,
      APP_ROUTES.suppliers,
      APP_ROUTES.expenses,
      APP_ROUTES.sales,
      APP_ROUTES.shifts,
      reportScreenRoute('sales'),
      APP_ROUTES.users,
      APP_ROUTES.branches,
      APP_ROUTES.floorPlan,
      APP_ROUTES.kitchenDisplay,
      APP_ROUTES.wasteCenter,
      APP_ROUTES.costingCenter,
      APP_ROUTES.accounts,
      APP_ROUTES.payments,
      APP_ROUTES.journal,
      APP_ROUTES.treasury,
      APP_ROUTES.reconciliation,
      APP_ROUTES.settings,
      APP_ROUTES.auditLog,
    ];
    for (const route of criticalRoutes) {
      expect(allDiscoverable.has(route), `Route ${route} is not discoverable from the sidebar`).toBe(true);
    }
  });
});

describe('Flat sidebar disclosure', () => {
  it('has collapsed group buttons and one level of links, never a page tab rail', () => {
    const layout = read('src/components/Layout.tsx');
    expect(layout).toContain('data-testid={`nav-group-entry-${group}`}');
    expect(layout).toContain('aria-expanded={expanded}');
    expect(layout).toContain('hidden={!expanded}');
    expect(layout).toContain('data-testid={`sidebar-nav-item-${item.id}`}');
    expect(layout).toContain('to={item.route}');
    expect(layout).not.toContain('section-workspace-tabs');
    expect(layout).not.toContain('to={landing.route}');
  });

  it('keeps same-purpose inventory batch routes exclusive in discovery without dropping either permission path', () => {
    const batches = MENU_ITEMS.find((item) => item.route === APP_ROUTES.inventoryBatches);
    const rawBatches = MENU_ITEMS.find((item) => item.route === APP_ROUTES.rawBatches);
    expect(batches?.permission).toBe('inventory.view');
    expect(rawBatches?.permission).toBe('raw_materials.view');
    expect(rawBatches?.hideWhenAllowed).toBe(batches?.permission);
    expect(read('src/components/Layout.tsx')).toContain('!can(item.hideWhenAllowed)');
    expect(read('src/components/CommandPalette.tsx')).toContain('can(item.hideWhenAllowed)');
  });

  it('uses one independent route per report while carrying its full permission set', () => {
    expect(REPORT_SCREEN_PATTERN).toBe('/reports/:reportKey');
    expect(read('src/app/routes.tsx')).toContain('path={REPORT_SCREEN_PATTERN}');
    for (const view of BASIC_REPORTS.flatMap((report) => report.views)) {
      const item = MENU_ITEMS.find((item) => item.route === reportScreenRoute(view.key));
      if (REPORT_NAVIGATION_ALIASES.has(view.key)) {
        expect(item, view.key).toBeUndefined();
        continue;
      }
      expect(item?.group, view.key).toBe('reports');
      expect(item?.permissionsAll, view.key).toEqual(view.permissions);
    }
  });
});

describe('Phase 4 — sidebar structure', () => {
  it('sidebar uses all defined menu groups', () => {
    const groupKeys = Object.keys(MENU_GROUPS);
    const usedGroups = new Set(MENU_ITEMS.map((i) => i.group));
    for (const g of groupKeys) {
      expect(usedGroups.has(g as keyof typeof MENU_GROUPS), `Menu group "${g}" has no items`).toBe(true);
    }
  });

  it('every MENU_ITEM has a valid icon registered in Layout', () => {
    const layoutSource = read('src/components/Layout.tsx');
    const uniqueIcons = [...new Set(MENU_ITEMS.map((i) => i.icon))];
    for (const icon of uniqueIcons) {
      expect(layoutSource).toContain(`${icon}:`);
    }
  });
});
