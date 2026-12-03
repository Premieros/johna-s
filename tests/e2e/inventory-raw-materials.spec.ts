import { expect, test, type Page } from '@playwright/test';
import { mockSupabaseRealtime } from './mock-supabase-realtime';

const SUPABASE_ORIGIN = process.env.VITE_SUPABASE_URL || 'https://azzdesuowpdcoflmyezn.supabase.co';
const TEST_USER_ID = '00000000-0000-0000-0000-000000000071';
const BRANCH_ID = '00000000-0000-0000-0000-000000000072';
const WAREHOUSE_ID = '00000000-0000-0000-0000-000000000073';

function base64Url(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

const fakeJwt = [
  base64Url({ alg: 'none', typ: 'JWT' }),
  base64Url({ aud: 'authenticated', role: 'authenticated', sub: TEST_USER_ID, exp: Math.floor(Date.now() / 1000) + 3600 }),
  'inventory-e2e-signature',
].join('.');

const fakeSession = {
  access_token: fakeJwt,
  refresh_token: 'inventory-refresh-token',
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  token_type: 'bearer',
  user: { id: TEST_USER_ID, aud: 'authenticated', role: 'authenticated', email: 'inventory@example.test', user_metadata: {}, app_metadata: {} },
};

const fakeUser = {
  id: TEST_USER_ID,
  email: 'inventory@example.test',
  full_name: 'Inventory Admin',
  role: 'super_admin',
  is_active: true,
  branch_id: BRANCH_ID,
  created_at: new Date().toISOString(),
};

const branch = {
  id: BRANCH_ID,
  name: 'فرع الاختبار',
  name_en: 'Test Branch',
  is_active: true,
};

async function mockInventoryBackend(page: Page) {
  await mockSupabaseRealtime(page);
  await page.route(`${SUPABASE_ORIGIN}/auth/v1/**`, async (route) => {
    const url = route.request().url();
    if (url.includes('/auth/v1/user')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fakeSession.user) });
    }
    if (url.includes('/auth/v1/token')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fakeSession) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  await page.route(`${SUPABASE_ORIGIN}/rest/v1/**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const accept = route.request().headers()['accept'] || '';
    const single = accept.includes('application/vnd.pgrst.object+json');

    if (path.endsWith('/users')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(single ? fakeUser : [fakeUser]) });
    }
    if (path.endsWith('/branches')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([branch]) });
    }
    if (path.endsWith('/raw_materials')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { id: 'raw-with-balance', branch_id: BRANCH_ID, name: 'دقيق', measurement_unit: { name: 'كيلوجرام', symbol: 'كجم', code: 'kg' } },
          { id: 'raw-zero-balance', branch_id: BRANCH_ID, name: 'سكر', measurement_unit: { name: 'كيلوجرام', symbol: 'كجم', code: 'kg' } },
        ]),
      });
    }
    if (path.endsWith('/warehouses')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: WAREHOUSE_ID, branch_id: BRANCH_ID, name: 'المخزن الرئيسي', is_active: true }]) });
    }
    if (path.endsWith('/raw_material_warehouse_inventory')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { raw_material_id: 'raw-with-balance', branch_id: BRANCH_ID, warehouse_id: WAREHOUSE_ID, quantity: 8, avg_cost: 10 },
        ]),
      });
    }
    if (path.endsWith('/inventory') || path.endsWith('/product_components') || path.endsWith('/roles')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '[]', headers: { 'content-range': '0-0/0' } });
    }
    if (path.includes('/rpc/')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
}

async function login(page: Page) {
  await page.goto('/#/login');
  await page.locator('#login-username').fill('inventory-admin');
  await page.locator('#login-pin').fill('1234');
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/#\/dashboard$/);
}

test('inventory shows catalog raw materials even when no balance row exists', async ({ page }) => {
  await mockInventoryBackend(page);
  await login(page);
  await page.goto('/#/inventory');

  await expect(page.getByTestId('inventory-page')).toBeVisible();
  await expect(page.getByTestId('raw-material-branch-stock-panel')).toBeVisible();
  await expect(page.getByTestId(`raw-stock-row-raw-with-balance-${WAREHOUSE_ID}`)).toContainText('دقيق');
  await expect(page.getByTestId(`raw-stock-row-raw-with-balance-${WAREHOUSE_ID}`)).toContainText('8');
  await expect(page.getByTestId(`raw-stock-row-raw-zero-balance-${WAREHOUSE_ID}`)).toContainText('سكر');
  await expect(page.getByTestId(`raw-stock-row-raw-zero-balance-${WAREHOUSE_ID}`)).toContainText(/رصيد صفر|Zero balance/);
});

async function mockLatestPrices(page: Page) {
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_raw_material_current_prices**`, route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify([
      { raw_material_id: 'raw-with-balance', branch_id: BRANCH_ID, unit_cost: 12.5, price_source: 'pricing', priced_at: '2026-10-16T00:00:00Z', reference_number: 'PRICE-1' },
      { raw_material_id: 'raw-zero-balance', branch_id: BRANCH_ID, unit_cost: null, price_source: 'unpriced', priced_at: null, reference_number: null },
    ]),
  }));
}

function isValuationOrBatchRead(value: string): boolean {
  const url = new URL(value);
  if (url.pathname.endsWith('/rpc/get_raw_material_cost_valuation_overview') || url.pathname.endsWith('/raw_material_batches')) return true;
  // The shared low-stock notifier can read branch quantities on any page. It
  // neither prices materials nor loads the inventory metadata/valuation under test.
  const columns = url.searchParams.get('select') || '';
  return url.pathname.endsWith('/raw_material_inventory') && (columns.includes('avg_cost') || columns.includes('*'));
}

test('current raw prices render without FIFO valuation reads', async ({ page }) => {
  await mockInventoryBackend(page);
  await mockLatestPrices(page);
  const expensiveReads: string[] = [];
  page.on('request', request => {
    if (isValuationOrBatchRead(request.url())) expensiveReads.push(request.url());
  });
  await login(page);
  await page.getByTestId('nav-group-entry-finance').click();
  await page.getByTestId('sidebar-nav-item-costing-raw-prices').click();
  await expect(page).toHaveURL(/#\/costing\/raw-prices$/);
  await page.getByTestId('costing-run-report').click();
  const prices = page.getByTestId('raw-latest-price-table');
  await expect(prices).toBeVisible();
  await expect(prices.getByRole('cell', { name: /12.5 EGP/ })).toBeVisible();
  await expect(prices.getByRole('cell', { name: /غير مسعّرة|Unpriced/ }).first()).toBeVisible();
  expect(expensiveReads).toEqual([]);
});

test('raw material catalog prices skip inventory metadata and batch history', async ({ page }) => {
  await mockInventoryBackend(page);
  await mockLatestPrices(page);
  const expensiveReads: string[] = [];
  page.on('request', request => {
    if (isValuationOrBatchRead(request.url())) expensiveReads.push(request.url());
  });
  await login(page);
  await page.goto('/#/raw-materials');
  await expect(page.getByTestId('raw-materials-page').getByRole('cell', { name: '12.5', exact: true })).toBeVisible();
  expect(expensiveReads).toEqual([]);
});

const LIST_SCOPE_CASES = [
  { path: 'purchases/rfqs', view: 'rfqs', table: 'rfqs', field: 'rfq_number', alias: null },
  { path: 'warehouses', view: 'warehouses', table: 'warehouses', field: 'name', alias: 'search_branch' },
  { path: 'purchases/requests', view: 'purchase-requests', table: 'purchase_requests', field: 'request_number', alias: 'search_supplier' },
  { path: 'purchases', view: 'purchases', table: 'purchases', field: 'invoice_number', alias: 'search_supplier' },
  { path: 'stock-counts', view: 'stock-counts', table: 'stock_counts', field: 'count_number', alias: 'search_warehouse' },
] as const;

for (const { path, view, table, field, alias } of LIST_SCOPE_CASES) {
  test(`${view} searches across authorized rows before pagination`, async ({ page }) => {
    await mockInventoryBackend(page);
    await mockLatestPrices(page);
    const needle = 'ScopeSearch741';
    const term = alias ? needle : 'Archive-741';
    const fixture = (index: number, label: string) => ({
      id: `list-row-${index}`,
      [field]: label,
      branch_id: BRANCH_ID,
      branch,
      address: index === 140 ? needle : '',
      supplier: { id: 'supplier-search-fixture', name: index === 140 ? needle : 'Other supplier' },
      warehouse: { id: WAREHOUSE_ID, name: index === 140 ? needle : 'Other warehouse' },
      is_active: true,
      items: [],
      status: 'draft',
      count_type: 'full',
      priority: 'normal',
      subtotal: 12.0,
      total: 12.0,
      paid_amount: 0,
      payment_method: 'cash',
      created_at: '2025-12-02T10:00:00.000Z',
    });
    const first = Array.from({ length: 101 }, (_, i) => fixture(i, `Current row ${i}`));
    const old = fixture(140, 'Archive-741');
    const filtered: URL[] = [];
    await page.route(new RegExp(`/rest/v1/${table}(?:\\?.*)?$`), async route => {
      const url = new URL(route.request().url());
      const searchable = url.searchParams.getAll('or').some(v => v.includes(`${field}.ilike.`));
      if (searchable) filtered.push(url);
      return route.fulfill({ json: searchable ? [old] : first });
    });
    await login(page);
    await page.goto(`/#/${path}`);
    const results = page.getByTestId(`${view}-table-panel`).locator('tbody');
    await expect(results.getByText('Current row 0', { exact: true })).toBeVisible();
    await expect(results.getByText('Archive-741', { exact: true })).toHaveCount(0);
    await page.getByTestId(`${view}-search`).fill(term);
    await expect(results.getByText('Archive-741', { exact: true })).toBeVisible();
    await expect(results.getByText('Current row 0', { exact: true })).toHaveCount(0);
    expect(filtered).toHaveLength(1);
    const query = filtered[0].searchParams;
    expect(query.get('branch_id')).toBe(`eq.${BRANCH_ID}`);
    expect(query.get('limit')).toBe('101');
    expect(query.getAll('or').some(v => v.includes(`${field}.ilike.*${term}*`))).toBeTruthy();
    if (alias) {
      expect(query.getAll('or').some(v => v.includes(`${alias}.not.is.null`))).toBeTruthy();
      expect(query.get(`${alias}.or`)).toContain(`name.ilike.*${term}*`);
      expect(query.get('select')).toContain(`${alias}:`);
    }
  });
}

test('batch expiry queue sends a branch-scoped, sorted query before paging', async ({ page }) => {
  await mockInventoryBackend(page);
  const observed: { method: string; query: URLSearchParams }[] = [];
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/raw_material_batches**`, async route => {
    const query = new URL(route.request().url()).searchParams;
    observed.push({ method: route.request().method(), query });
    const shouldShow = query.getAll('or').some(value => value.startsWith('(and(quantity.gt.0,expiry_date.lte.'));
    return route.fulfill({ json: shouldShow ? [{
      id: 'raw-test-batch', branch_id: BRANCH_ID, warehouse_id: WAREHOUSE_ID,
      batch_number: 'LOT-205', quantity: 4, unit_cost: 0, expiry_date: '2026-01-01',
      raw_material: { name: 'Archived flour', code: 'FL-205' },
    }] : [] });
  });
  await login(page);
  await page.goto('/#/inventory-batches');
  const surface = page.getByTestId('inventory-batches-page');
  await surface.getByRole('combobox', { name: /الحالة|Status/ }).selectOption('expiry_attention');
  await expect(surface.getByRole('cell', { name: 'LOT-205' })).toBeVisible();
  await surface.getByRole('searchbox').fill('LOT-205');
  await expect.poll(() => observed.filter(({ query }) => query.getAll('or').some(value => value.includes('batch_number.ilike.*LOT-205*'))).length).toBe(1);
  const searchRequest = observed.find(({ query }) => query.getAll('or').some(value => value.includes('batch_number.ilike.*LOT-205*')));
  expect(searchRequest?.method).toBe('GET');
  expect(searchRequest?.query.get('branch_id')).toBe(`eq.${BRANCH_ID}`);
  expect(searchRequest?.query.get('order')).toBe('expiry_date.asc,id.asc');
  expect(searchRequest?.query.get('limit')).toBe('101');
  expect(searchRequest?.query.getAll('or')).toEqual([
    expect.stringMatching(/^\(and\(quantity\.gt\.0,expiry_date\.lte\.\d{4}-\d{2}-\d{2}\)\)$/),
    '(batch_number.ilike.*LOT-205*,search_material.not.is.null,search_warehouse.not.is.null)',
  ]);
});
