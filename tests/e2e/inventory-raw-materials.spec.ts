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
