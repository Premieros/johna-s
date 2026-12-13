import { expect, test, type Page } from '@playwright/test';
import { mockSupabaseRealtime } from './mock-supabase-realtime';

const SUPABASE_ORIGIN = process.env.VITE_SUPABASE_URL || 'https://azzdesuowpdcoflmyezn.supabase.co';
const TEST_USER_ID = '00000000-0000-0000-0000-000000000001';

function base64Url(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

const fakeUser = {
  id: TEST_USER_ID,
  email: 'e2e@example.test',
  full_name: 'E2E Admin',
  role: 'super_admin',
  is_active: true,
  branch_id: null,
  created_at: new Date().toISOString(),
};

async function mockAuthenticatedApp(page: Page, actor = fakeUser) {
  const fakeJwt = [
    base64Url({ alg: 'none', typ: 'JWT' }),
    base64Url({ aud: 'authenticated', role: 'authenticated', sub: actor.id, email: actor.email, exp: Math.floor(Date.now() / 1000) + 3600 }),
    'e2e-signature',
  ].join('.');

  const fakeSession = {
    access_token: fakeJwt,
    refresh_token: 'e2e-refresh-token',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    token_type: 'bearer',
    user: { id: actor.id, aud: 'authenticated', role: 'authenticated', email: actor.email, user_metadata: {}, app_metadata: {} },
  };
  // Navigation is tested independently of optional network assets so a font or
  // customer-support CDN outage cannot become an application console failure.
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  await page.route('https://premieros-ai-sales-agent.vercel.app/support/widget.js', route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await mockSupabaseRealtime(page);
  // Register broad mocks first; specific mocks below intentionally win because
  // Playwright matches the most recently registered route first.
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/**`, async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.route(`${SUPABASE_ORIGIN}/rpc/**`, async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });

  await page.route(`${SUPABASE_ORIGIN}/auth/v1/**`, async (route) => {
    const url = route.request().url();
    if (url.includes('/auth/v1/user')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fakeSession.user) });
      return;
    }
    if (url.includes('/auth/v1/token')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fakeSession) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  await page.route(new RegExp(`${SUPABASE_ORIGIN.replace('.', '\\.')}/rest/v1/users(?:\\?.*)?$`), async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([actor]) });
  });

  await page.route(new RegExp(`${SUPABASE_ORIGIN.replace('.', '\\.')}/rest/v1/roles(?:\\?.*)?$`), async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });

  await page.route(new RegExp(`${SUPABASE_ORIGIN.replace('.', '\\.')}/rest/v1/rpc/get_login_email(?:\\?.*)?$`), async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, email: fakeSession.user.email }),
    });
  });

  await page.route(new RegExp(`${SUPABASE_ORIGIN.replace('.', '\\.')}/rest/v1/rpc/record_login_success(?:\\?.*)?$`), async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
  });

  await page.route(new RegExp(`${SUPABASE_ORIGIN.replace('.', '\\.')}/rest/v1/rpc/record_login_failure(?:\\?.*)?$`), async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
  });
}

async function loginAsE2EAdmin(page: Page) {
  await page.goto('/#/login');
  await page.locator('#login-username').fill('e2e-admin');
  await page.locator('#login-pin').fill('1234');
  await page.locator('form').getByRole('button', { name: /دخول|تسجيل الدخول|Sign in/i }).click();
  await expect(page).toHaveURL(/#\/dashboard$/);
}

const NAV_GROUP_BY_ROUTE: Record<string, string> = {
  '/branches': 'admin',
  '/inventory': 'inventory',
  '/pos': 'operations',
  '/reports/sales': 'reports',
  '/settings/tax': 'preferences',
  '/purchases/receipts': 'purchasing',
};

async function clickRouteLink(page: Page, route: string) {
  const group = NAV_GROUP_BY_ROUTE[route];
  if (!group) throw new Error(`No section mapped for ${route}`);
  const section = page.getByTestId(`nav-group-entry-${group}`);
  await expect(section).toBeVisible();
  if (await section.getAttribute('aria-expanded') !== 'true') await section.click();
  const directLink = page.locator(`[data-testid^="sidebar-nav-item-"][href="#${route}"]`);
  await expect(directLink).toBeVisible();
  await directLink.click();
}

test.describe('dashboard and navigation actions', () => {
  test.beforeEach(async ({ page }) => {
    await mockAuthenticatedApp(page);
    await loginAsE2EAdmin(page);
  });

  test('dashboard renders the application shell without console errors', async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });

    await expect(page.locator('header').first()).toBeVisible();
    await expect(page.locator('main').first()).toBeVisible();
    const mainGroup = page.getByTestId('nav-group-entry-main');
    const operationsGroup = page.getByTestId('nav-group-entry-operations');
    await expect(mainGroup).toHaveAttribute('aria-expanded', 'false');
    await expect(operationsGroup).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId('sidebar-nav-item-dashboard')).toBeHidden();
    await expect(page.getByTestId('sidebar-nav-item-pos')).toBeHidden();
    await operationsGroup.click();
    await expect(page).toHaveURL(/#\/dashboard$/);
    await expect(operationsGroup).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('sidebar-nav-item-pos')).toBeVisible();
    await operationsGroup.click();
    await expect(page.getByTestId('sidebar-nav-item-pos')).toBeHidden();
    await expect(page.getByTestId('section-workspace-tabs')).toHaveCount(0);
    expect(consoleErrors).toEqual([]);
  });

  test('sidebar navigation actions keep stable route targets', async ({ page }) => {
    const cases = ['/branches', '/inventory', '/pos', '/reports/sales', '/settings/tax', '/purchases/receipts'];
    for (const route of cases) {
      await clickRouteLink(page, route);
      await expect(page).toHaveURL(new RegExp(`#${route}$`));
      await page.goto('/#/dashboard');
    }
  });

  test('running a selected report keeps its screen and sends the selected report type', async ({ page }) => {
    const calls: Array<{ p_report_type: string; p_from_date: string; p_to_date: string }> = [];
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_operational_report_page`, async route => {
      calls.push(route.request().postDataJSON());
      await route.fulfill({ json: { rows: [], summary: { total: 0, count: 0 } } });
    });

    const reports = page.getByTestId('nav-group-entry-reports');
    await reports.click();
    for (const type of ['purchases', 'expenses']) {
      await page.getByTestId(`sidebar-nav-item-report-${type}`).click();
      await expect(page).toHaveURL(new RegExp(`#/reports/${type}$`));
      const workspace = page.getByTestId('unified-reports-center');
      const heading = type === 'purchases' ? /^(فواتير المشتريات|Purchase invoices)$/ : /^(تفاصيل المصروفات|Expense details)$/;
      const workspaceHeading = workspace.locator(':scope > div').first().getByRole('heading', { level: 1, name: heading });
      await expect(workspaceHeading).toBeVisible();
      await workspace.getByTestId('run-report-button').click();
      await expect(page).toHaveURL(new RegExp(`#/reports/${type}\\?from=\\d{4}-\\d{2}-\\d{2}&to=\\d{4}-\\d{2}-\\d{2}$`));
      await expect(workspaceHeading).toBeVisible();
      await expect.poll(() => calls.map(call => call.p_report_type)).toEqual(type === 'purchases' ? ['purchases'] : ['purchases', 'expenses']);
      const params = new URLSearchParams(new URL(page.url()).hash.split('?')[1]);
      expect(calls[calls.length - 1]).toMatchObject({ p_from_date: params.get('from'), p_to_date: params.get('to') });
    }
  });

  test('report filters stay compact on a phone and expose the same options on demand', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#/reports/purchases');
    const toolbar = page.getByTestId('compact-report-toolbar');
    const filters = toolbar.getByRole('button', { name: /^(الفلاتر|Filters)$/ });
    await expect(filters).toHaveAttribute('aria-expanded', 'false');
    await expect(toolbar.getByTestId('run-report-button')).toBeVisible();
    await expect(toolbar.locator('input[type="date"]').first()).toBeHidden();
    await expect.poll(async () => (await toolbar.boundingBox())?.height ?? 999).toBeLessThan(112);
    await filters.click();
    await expect(toolbar.locator('input[type="date"]').first()).toBeVisible();
    await expect(toolbar.getByLabel(/عرض المشتريات حسب|Purchase view/)).toBeVisible();
    await filters.click();
    await expect(toolbar.locator('input[type="date"]').first()).toBeHidden();
    await expect(page).toHaveURL(/#\/reports\/purchases$/);
  });

  test('fresh deep links keep all groups closed and keyboard disclosures never navigate', async ({ page }) => {
    await page.goto('/#/payments/suppliers');
    await page.reload();
    const sidebar = page.getByTestId('app-navigation');
    await expect(sidebar).toBeVisible();
    const groupButtons = sidebar.locator('button[aria-expanded]');
    expect(await groupButtons.count()).toBeGreaterThan(3);
    await expect(sidebar.locator('button[aria-expanded="true"]')).toHaveCount(0);
    const finance = page.getByTestId('nav-group-entry-finance');
    const inventory = page.getByTestId('nav-group-entry-inventory');
    await finance.focus();
    await page.keyboard.press('Enter');
    await expect(finance).toBeFocused();
    await expect(finance).toHaveAttribute('aria-expanded', 'true');
    await expect(page).toHaveURL(/#\/payments\/suppliers$/);
    await expect(page.getByTestId('sidebar-nav-item-supplier-payments')).toHaveAttribute('aria-current', 'page');
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('nav-group-pages-finance').getByRole('link').first()).toBeFocused();
    await inventory.focus();
    await page.keyboard.press('Space');
    await expect(inventory).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('nav-group-pages-inventory').getByRole('link', { name: /^(دفعات الخامات|Raw Material Batches)$/ })).toHaveCount(1);
    await expect(page.getByTestId('sidebar-nav-item-report-sales_materials')).toHaveCount(0);
    await expect(page).toHaveURL(/#\/payments\/suppliers$/);
    await page.getByTestId('sidebar-nav-item-stock-counts').click();
    await expect(page).toHaveURL(/#\/stock-counts$/);
    await expect(page.getByTestId('section-workspace-tabs')).toHaveCount(0);
  });

  test('remembers group and screen order after refresh, isolates accounts, and restores defaults', async ({ page }) => {
    const edit = page.getByTestId('sidebar-order-edit');
    const inventory = page.getByTestId('nav-group-entry-inventory');
    const groupIds = () => page.getByTestId('app-navigation').locator('[data-testid^="nav-group-entry-"]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid')));
    const inventoryIds = () => page.getByTestId('nav-group-pages-inventory').getByRole('link').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid')));
    const enterSession = async (actor: typeof fakeUser) => {
      await page.getByTestId('sign-out-button').first().click();
      await expect(page).toHaveURL(/#\/login$/);
      await mockAuthenticatedApp(page, actor);
      await loginAsE2EAdmin(page);
    };

    await expect(inventory).toBeVisible();
    const defaultGroups = await groupIds();
    expect(defaultGroups.length).toBeGreaterThan(3);
    await inventory.click();
    const defaultLinks = await inventoryIds();
    await edit.click();
    const groupUp = page.getByTestId('sidebar-order-group-inventory-up');
    await groupUp.focus();
    await page.keyboard.press('Enter');
    await expect(groupUp).toBeFocused();
    const linkUp = page.getByTestId('sidebar-order-link-stock-counts-up');
    await linkUp.click();
    const myGroups = await groupIds();
    const myLinks = await inventoryIds();
    expect(myGroups).not.toEqual(defaultGroups);
    expect(myLinks).not.toEqual(defaultLinks);
    await expect(page).toHaveURL(/#\/dashboard$/);
    await edit.click();
    await page.reload();
    await expect(inventory).toHaveAttribute('aria-expanded', 'false');
    await expect(edit).toHaveAttribute('aria-pressed', 'false');
    expect(await groupIds()).toEqual(myGroups);
    await inventory.click();
    expect(await inventoryIds()).toEqual(myLinks);

    await enterSession({ ...fakeUser, id: '00000000-0000-0000-0000-000000000002', email: 'other@example.test' });
    await expect(inventory).toHaveAttribute('aria-expanded', 'false');
    expect(await groupIds()).toEqual(defaultGroups);
    await inventory.click();
    expect(await inventoryIds()).toEqual(defaultLinks);

    await enterSession(fakeUser);
    await expect(inventory).toHaveAttribute('aria-expanded', 'false');
    expect(await groupIds()).toEqual(myGroups);
    await edit.click();
    await page.getByTestId('sidebar-order-reset').click();
    expect(await groupIds()).toEqual(defaultGroups);
    await page.reload();
    await expect(inventory).toHaveAttribute('aria-expanded', 'false');
    expect(await groupIds()).toEqual(defaultGroups);
    await inventory.click();
    expect(await inventoryIds()).toEqual(defaultLinks);
  });

  test('sidebar ordering controls remain usable in the mobile drawer', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 840 });
    await page.getByTestId('sidebar-open').click();
    await page.getByTestId('sidebar-order-edit').click();
    const inventory = page.getByTestId('nav-group-entry-inventory');
    await inventory.click();
    await page.getByTestId('sidebar-order-link-stock-counts-up').click();
    await expect(page).toHaveURL(/#\/dashboard$/);
    await page.getByTestId('sidebar-order-edit').click();
    await page.getByTestId('sidebar-nav-item-stock-counts').click();
    await expect(page).toHaveURL(/#\/stock-counts$/);
    await expect(page.getByTestId('mobile-sidebar-backdrop')).toHaveCount(0);
  });

  test('mobile sidebar scrolls above the bottom bar without scrolling the page underneath', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 500 });
    await page.getByTestId('app-main').evaluate((element) => { element.style.minHeight = '200vh'; });
    await page.evaluate(() => window.scrollTo(0, 120));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(120);
    await page.getByTestId('sidebar-open').click();
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).overflowY)).toBe('hidden');

    const navigation = page.getByTestId('app-navigation');
    await page.getByTestId('nav-group-entry-inventory').click();
    await navigation.evaluate((element) => { element.scrollTop = 0; });
    await expect.poll(() => navigation.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
    const navBounds = await navigation.boundingBox();
    if (!navBounds) throw new Error('Sidebar navigation is not visible');
    await page.mouse.move(navBounds.x + navBounds.width / 2, navBounds.y + 80);
    await page.mouse.wheel(0, 1600);
    await expect.poll(() => navigation.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    const lastGroup = navigation.locator('[data-testid^="nav-group-entry-"]').last();
    await expect(lastGroup).toBeInViewport();
    await expect.poll(() => lastGroup.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);

    await page.mouse.wheel(0, 1600);
    expect(await page.evaluate(() => window.scrollY)).toBe(120);
    await lastGroup.click();
    await expect(lastGroup).toHaveAttribute('aria-expanded', 'true');
    await page.getByTestId('sidebar-close').click();
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).overflowY)).not.toBe('hidden');
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(120);
  });

  test('mobile opens a standalone screen and closes the sidebar without duplicating navigation', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 840 });
    await page.getByTestId('sidebar-open').click();
    await clickRouteLink(page, '/settings/tax');
    await expect(page).toHaveURL(/#\/settings\/tax$/);
    await expect(page.getByTestId('mobile-sidebar-backdrop')).toHaveCount(0);
    await expect(page.getByTestId('settings-section-rail')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: /الضريبة|Tax/, exact: true }).first()).toBeVisible();
  });

  test('legacy center links and report bookmarks remain functional', async ({ page }) => {
    await page.goto('/#/inventory-center');
    await expect(page).toHaveURL(/#\/inventory$/);
    await page.goto('/#/reports?type=sales');
    await expect(page.getByTestId('run-report-button')).toBeVisible();
    await page.goto('/#/financial-reports?view=trial_balance');
    await expect(page.getByTestId('unified-reports-center')).toContainText(/ميزان المراجعة|Trial balance/);
  });

  test('header actions are real actions, not placeholders', async ({ page }) => {
    const activeOrders = page.getByRole('button', { name: /الطلبات النشطة|Active orders/i }).first();
    await expect(activeOrders).toBeVisible();
    await activeOrders.click();
    await expect(page).toHaveURL(/#\/floor-plan$/);
    await page.goto('/#/dashboard');

    const themeButton = page.getByRole('button', { name: /تغيير المظهر|Toggle theme|Dark mode|Light mode/i }).first();
    await expect(themeButton).toBeVisible();
    await themeButton.click();
    await expect(page.locator('html')).toHaveAttribute('class', /dark/);

    await page.goto('/#/dashboard');
    const signOut = page.getByRole('button', { name: /تسجيل الخروج|Sign out/i }).first();
    await expect(signOut).toBeVisible();
    await signOut.click();
    await expect(page).toHaveURL(/#\/login$/);
  });
  test('dashboard opens Today and applies complete custom Cairo dates on phone and desktop', async ({ page }) => {
    const reads: Record<string, unknown>[] = [];
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_dashboard_sales_snapshot**`, async (route) => {
      reads.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ current: {}, previous: {} }) });
    });
    await expect(page.getByTestId('dashboard-range-today')).toHaveAttribute('aria-pressed', 'true');
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.getByTestId('dashboard-range-custom').click();
      await page.getByTestId('dashboard-custom-from').fill('2026-09-01');
      await page.getByTestId('dashboard-custom-to').fill('2026-09-30');
      await page.getByTestId('dashboard-custom-period').getByRole('button', { name: /تطبيق|Apply/ }).click();
      await expect(page.getByTestId('dashboard-selected-dates')).toHaveText('2026-09-01 — 2026-09-30');
      await expect.poll(() => reads[reads.length - 1]?.p_current_to).toBe('2026-09-30T20:59:59.999Z');
      expect(reads[reads.length - 1]?.p_current_from).toBe('2026-08-31T21:00:00.000Z');
      await expect(page.getByTestId('dashboard-custom-period')).toHaveCount(0);
      await page.getByTestId('dashboard-range-previous_month').click();
      await expect(page.getByTestId('dashboard-range-previous_month')).toHaveAttribute('aria-pressed', 'true');
    }
  });

  test('operational reports request 100-row pages with full totals on phone and desktop', async ({ page }) => {
    const reads: Record<string, unknown>[] = [];
    let fullSalesReads = 0;
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/sales**`, async route => {
      fullSalesReads += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    });
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_operational_report_page**`, async route => {
      const args = route.request().postDataJSON(); reads.push(args);
      const start = Number(args.p_page) * 100;
      const rows = Array.from({ length: Math.min(100, 205 - start) }, (_, i) => ({
        id: `p-${start + i}`, invoice_number: `PAGE-${start + i}`, created_at: '2026-10-06T08:00:00Z',
        total: 10, paid_amount: 10, refunded_amount: 0, status: 'completed',
      }));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ rows, summary: { total: 2050, count: 205 }, metrics: {'Subtotal':0,'Discount':0,'Tax':0,'Invoice Total':2050,'Paid':2050,'Refunded':0,'Net Sales':2050,'Net Collection':2050} }) });
    });
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/#/reports');
      // Same-hash navigation keeps the prior page; start each viewport from a fresh document.
      await page.reload();
      await page.getByTestId('run-report-button').click();
      const results = width < 640 ? page.getByTestId('reports-mobile-results') : page.getByRole('table');
      await expect(results.getByText('PAGE-0', { exact: true })).toBeVisible();
      expect(reads[reads.length - 1]?.p_page_size).toBe(100);
      if (width >= 640) {
        const grid = page.locator('.report-grid').filter({ has: results });
        await expect(grid.locator('thead')).toHaveCSS('position', 'sticky');
        await expect(results.getByText('PAGE-0', { exact: true })).toHaveAttribute('data-primary', 'true');
        await expect(results.getByText('PAGE-0', { exact: true })).toHaveCSS('position', 'sticky');
        const headings = await grid.locator('thead th').allTextContents();
        const netColumn = headings.findIndex(text => /صافي المبيعات|Net Sales/.test(text));
        expect(netColumn).toBeGreaterThanOrEqual(0);
        const totalCells = page.getByTestId('report-grand-total').locator('td');
        await expect(totalCells).toHaveCount(headings.length);
        await expect(totalCells.nth(netColumn)).toContainText('2,050');
        expect(await totalCells.nth(netColumn).getAttribute('colspan')).toBeNull();
        const top = await grid.locator('thead').evaluate(el => el.getBoundingClientRect().top);
        await grid.evaluate(el => { el.scrollTop = 350; });
        expect(Math.abs((await grid.locator('thead').evaluate(el => el.getBoundingClientRect().top)) - top)).toBeLessThan(2);
      }
      const pager = page.getByRole('navigation', { name: /صفحات التقرير|Report pages/ });
      await expect(pager).toContainText('205');
      await pager.getByRole('button', { name: /التالي|Next/ }).click();
      await expect(results.getByText('PAGE-100', { exact: true })).toBeVisible();
      expect(reads[reads.length - 1]?.p_page).toBe(1);
      await expect(pager).toContainText('205');
      if (width>=640) { const headings=await results.locator('thead th').allTextContents(); const index=headings.findIndex(text=>/صافي المبيعات|Net Sales/.test(text)); await expect(page.getByTestId('report-grand-total').locator('td').nth(index)).toContainText('2,050'); }
      expect(fullSalesReads).toBe(0);
    }
  });

  test('report tools share the canonical dataset and compare compact server totals', async ({ page }) => {
    const rows=Array.from({length:205},(_,index)=>({id:`tool-${index}`,invoice_number:`TOOL-${index}`,created_at:'2026-10-06T08:00:00Z',subtotal:10,total:10,paid_amount:10,refunded_amount:0,status:'completed'}));
    let datasetReads=0; let metricReads=0; let directSalesReads=0;
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/sales**`,async route=>{directSalesReads++;await route.fulfill({status:200,contentType:'application/json',body:'[]'});});
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_operational_report_page**`,async route=>{
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({rows:rows.slice(0,100),summary:{total:2050,count:205}})});
    });
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_operational_report_dataset**`,async route=>{
      datasetReads++; await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({rows,summary:{total:2050,count:205}})});
    });
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_operational_report_metrics**`,async route=>{
      metricReads++;await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({'Subtotal':1000,'Discount':0,'Tax':0,'Invoice Total':1000,'Paid':1000,'Refunded':0,'Net Sales':1000,'Net Collection':1000})});
    });
    await page.goto('/#/reports');
    await page.getByTestId('run-report-button').click();
    await expect(page.getByRole('table').getByText('TOOL-0',{exact:true})).toBeVisible();
    expect(datasetReads).toBe(0);
    const tools=page.getByTestId('report-workbench');
    await tools.getByRole('button',{name:/أدوات الجدول والتحليل الكامل|Table tools & full analysis/}).click();
    await expect(tools.getByText(/205 (صف|rows) \/ 205/)).toBeVisible();
    await tools.getByRole('button',{name:/مقارنة بالفترة السابقة|Compare previous period/}).click();
    await expect(tools.getByText(/الفترة المقارنة:|Comparison period:/)).toBeVisible();
    expect(metricReads).toBe(1); expect(datasetReads).toBe(1);
    await tools.getByRole('button',{name:/مقارنة بالفترة السابقة|Compare previous period/}).click();
    await expect(tools.getByText(/الفترة المقارنة:|Comparison period:/)).toBeVisible();
    expect(metricReads).toBe(1);
    await tools.getByText(/الأعمدة والفلاتر والعرض والتثبيت|Columns, filters, widths & pinning/, { exact: true }).click();
    await tools.getByRole('textbox',{name:/^(الفاتورة فلتر|Invoice filter)$/}).fill('TOOL-204');
    await expect(tools.getByRole('button',{name:'TOOL-204',exact:true})).toBeVisible();
    const download=page.waitForEvent('download');
    await tools.getByRole('button',{name:'CSV',exact:true}).click();
    await download;
    expect(datasetReads).toBe(1); expect(directSalesReads).toBe(0);
  });

  test('inventory and low-stock use aggregate source results without reading batches in the browser', async ({ page }) => {
    let stockReads=0; let batchReads=0;
    // Start a fresh report document before counting report requests.
    await page.goto('/#/reports?type=inventory');
    await page.reload();
    await expect(page.getByTestId('run-report-button')).toBeVisible();
    for (const table of ['raw_material_batches','inventory_unit_batches','raw_material_inventory']) {
      await page.route(`${SUPABASE_ORIGIN}/rest/v1/${table}**`,async route=>{ batchReads++; await route.fulfill({status:200,contentType:'application/json',body:'[]'}); });
    }
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_operational_stock_source**`,async route=>{
      stockReads++;
      const low=route.request().postDataJSON().p_low_stock;
      const data={rawRows:low?[]:[{branch_id:'branch',warehouse_id:'warehouse',raw_material_id:'material',quantity:5,raw_material:{id:'material',name:'CANONICAL-STOCK',code:'RAW'},warehouse:{name:'Warehouse'}}],unitRows:[],
        rawMasters:low?[{id:'material',branch_id:'branch',name:'CANONICAL-LOW-STOCK',code:'RAW',min_stock:10}]:[],
        rawBalances:low?[{raw_material_id:'material',branch_id:'branch',quantity:5}]:[],unitMasters:[],unitBatches:[]};
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data)});
    });
    await page.getByTestId('run-report-button').click();
    await expect(page.getByRole('table').getByText('CANONICAL-STOCK',{exact:true})).toBeVisible();
    const tools=page.getByTestId('report-workbench');
    await tools.getByRole('button',{name:/أدوات الجدول والتحليل الكامل|Table tools & full analysis/}).click();
    await expect(tools.getByText(/1 (صف|rows) \/ 1/)).toBeVisible();
    expect(stockReads).toBe(1);
    await page.goto('/#/reports?type=low_stock');
    await page.getByTestId('run-report-button').click();
    await expect(page.getByRole('table').getByText('CANONICAL-LOW-STOCK',{exact:true})).toBeVisible();
    await expect.poll(() => stockReads).toBe(2); expect(batchReads).toBe(0);
  });

  test('employee reports retain distinct cashier identities through the canonical sales dataset', async ({ page }) => {
    let directReads=0; let datasetReads=0;
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/sales**`,async route=>{directReads++;await route.fulfill({status:200,contentType:'application/json',body:'[]'});});
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_operational_report_dataset**`,async route=>{
      datasetReads++;
      const rows=['first','second'].map(cashier_id=>({id:cashier_id,branch_id:'branch',cashier_id,cashier:{full_name:'SAME-CASHIER-NAME'},total:10,refunded_amount:0}));
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({rows,summary:{count:2,total:20}})});
    });
    await page.goto('/#/reports?type=sales_by_employee');
    await page.getByTestId('run-report-button').click();
    await expect(page.getByRole('table').getByText('SAME-CASHIER-NAME',{exact:true})).toHaveCount(2);
    expect(datasetReads).toBe(1);expect(directReads).toBe(0);
  });

  test('reports stay idle until requested and refresh canonical sales page after cashier view', async ({ page }) => {
    const datasetReads: Record<string, unknown>[] = [];
    const pageReads: Record<string, unknown>[] = [];
    const rows = [{ id: 'shared', invoice_number: 'SHARED-INVOICE', invoice_date: '2026-10-08', created_at: '2026-10-08T08:00:00Z', status: 'completed', payment_method: 'cash', paid_amount: 10, branch_id: 'branch', cashier_id: 'cashier', cashier: { full_name: 'SHARED-CASHIER' }, total: 10, refunded_amount: 0 }];
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_operational_report_dataset**`, async route => {
      datasetReads.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ rows, summary: { count: 1, total: 10 } }) });
    });
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_operational_report_page**`, async route => {
      pageReads.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ rows, summary: { count: 1, total: 10 } }) });
    });
    await page.goto('/#/reports?type=cashier_performance');
    const run = page.getByTestId('run-report-button');
    await expect(run).toBeVisible();
    expect(datasetReads).toHaveLength(0);
    expect(pageReads).toHaveLength(0);
    await run.click();
    await expect(page.getByRole('table').getByText('SHARED-CASHIER', { exact: true })).toBeVisible();
    expect(datasetReads).toHaveLength(1);
    await page.goto('/#/reports?type=sales');
    await expect(page.getByRole('table')).toHaveCount(0);
    expect(pageReads).toHaveLength(0);
    await run.click();
    await expect(page.getByRole('table').getByText('SHARED-INVOICE', { exact: true })).toBeVisible();
    expect(pageReads).toHaveLength(1);
    await page.getByRole('button', { name: /تحديث التقرير|Refresh report/ }).click();
    await expect.poll(() => pageReads.length).toBe(2);
    await expect(page.getByRole('table').getByText('SHARED-INVOICE', { exact: true })).toBeVisible();
  });

  test('KDS keeps overdue work visible and separates completed history and finishes only an empty voided order on phone and desktop', async ({ page }) => {
    const branch = '00000000-0000-0000-0000-000000000010';
    let finished = false;
    const historyReads: Record<string, unknown>[] = [];
    const finishReads: Record<string, unknown>[] = [];
    let ordinaryStatusWrites = 0;
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/branches**`, async route => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: branch, name: 'KDS Test', is_active: true }]) });
    });
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_my_kitchen_stations**`, async route => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: branch, code: 'main', name_ar: 'مطبخ', name_en: 'Kitchen', is_active: true }]) });
    });
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_kitchen_queue**`, async route => {
      const rows = [{ order_id: 'recent', order_number: 'RECENT-KDS', station: 'main', kitchen_status: 'sent', created_at: new Date(Date.now() - 60000).toISOString(), elapsed_seconds: 60, items: [{ product_name: 'Meal', quantity: 1 }] }];
      if (!finished) rows.push({ order_id: 'empty', order_number: 'VOIDED-KDS', station: 'main', kitchen_status: 'cooking', created_at: new Date(Date.now() - 3000000).toISOString(), elapsed_seconds: 3000, items: [], notes: '- Kitchen void: 1x Product' } as typeof rows[number]);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(rows) });
    });
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_kitchen_completed_history**`, async route => {
      const args = route.request().postDataJSON(); historyReads.push(args);
      const start = Number(args.p_page) * 100;
      const rows = Array.from({ length: Math.min(100, 205 - start) }, (_, i) => ({ order_id: `h-${start + i}`, order_number: `DONE-${start + i}`, kitchen_status: 'served', updated_at: new Date().toISOString() }));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ rows, count: 205 }) });
    });
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/finish_empty_kitchen_order**`, async route => {
      finishReads.push(route.request().postDataJSON()); finished = true;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, changed: true }) });
    });
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/set_kitchen_status**`, async route => {
      ordinaryStatusWrites += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: 'null' });
    });
    for (const width of [390, 1280]) {
      finished = false;
      const historyCount = historyReads.length;
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/#/kitchen-display');
      await page.reload();
      await expect(page.getByText('#RECENT-KDS', { exact: true })).toBeVisible();
      await expect(page.getByText('#VOIDED-KDS', { exact: true })).toBeVisible();
      expect(historyReads.length).toBe(historyCount);
      await page.getByRole('tab', { name: /تأخير 40–60 دقيقة|Overdue 40–60 min/ }).click();
      await expect(page.getByText('#VOIDED-KDS', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: /إنهاء الطلب الملغي الخالي من الأصناف|Finish empty voided order/ }).click();
      await expect(page.getByText('#VOIDED-KDS', { exact: true })).toHaveCount(0);
      expect(finishReads[finishReads.length - 1]).toEqual({ p_order_id: 'empty', p_branch_id: branch });
      expect(ordinaryStatusWrites).toBe(0);
      await page.getByRole('tab', { name: /^(منتهية|Completed)$/ }).click();
      await expect(page.getByText('#DONE-0', { exact: true })).toBeVisible();
      const pager = page.getByRole('navigation', { name: /صفحات الطلبات المنتهية|Completed order pages/ });
      await expect(pager).toContainText('205');
      await pager.getByRole('button', { name: /التالي|Next/ }).click();
      await expect(page.getByText('#DONE-100', { exact: true })).toBeVisible();
      expect(historyReads[historyReads.length - 1]?.p_page).toBe(1);
    }
  });

});

test('stock health opens from inventory and fetches only the selected branch on request', async ({ page }) => {
  await mockAuthenticatedApp(page);
  const branch = '00000000-0000-0000-0000-000000000004';
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/branches**`, route => route.fulfill({ json: [
    { id: branch, name: 'فرع اختبار المخزون', name_en: 'Stock Test Branch', is_active: true },
  ] }));
  const calls: unknown[] = [];
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_raw_stock_health**`, async route => {
    const params = route.request().postDataJSON();
    calls.push(params);
    return route.fulfill({ json: { branch_id: branch, from: '2026-11-03', to: '2026-12-02', rows: [
      { id: 'synthetic-flour', name: 'Synthetic flour', code: 'FL', unit: 'kg', on_hand: 6, net_issued: 3, cover_days: 60 },
    ] } });
  });
  await loginAsE2EAdmin(page);
  await page.getByTestId('nav-group-entry-inventory').click();
  await page.getByTestId('sidebar-nav-item-raw-stock-health').click();
  await expect(page).toHaveURL(/#\/raw-stock-health$/);
  const screen = page.getByTestId('raw-stock-health-page');
  await expect(screen).toBeVisible();
  expect(calls).toHaveLength(0);
  await screen.getByRole('button', { name: /عرض التقرير|Run report/ }).click();
  await expect(screen.getByRole('cell', { name: /Synthetic flour/ }).first()).toBeVisible();
  expect(calls).toEqual([{ p_branch_id: branch, p_mode: 'cover', p_offset: 0 }]);
  await screen.getByRole('combobox', { name: /نوع العرض|View/ }).selectOption('idle');
  expect(calls).toHaveLength(1);
  await expect(screen.getByRole('cell', { name: /Synthetic flour/ })).toHaveCount(0);
});
