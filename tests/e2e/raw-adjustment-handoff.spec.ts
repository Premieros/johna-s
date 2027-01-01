import { expect, test, type Page } from '@playwright/test';
import { mockSupabaseRealtime } from './mock-supabase-realtime';

const SUPABASE_ORIGIN = process.env.VITE_SUPABASE_URL || 'https://azzdesuowpdcoflmyezn.supabase.co';
const TEST_USER_ID = '00000000-0000-0000-0000-000000000071';
const BRANCH_ID = '00000000-0000-0000-0000-000000000072';
const WAREHOUSE_ID = '00000000-0000-0000-0000-000000000073';
const SECOND_WAREHOUSE = '00000000-0000-0000-0000-000000000074';
const MATERIAL_ID = '00000000-0000-0000-0000-000000000075';
const material = { id: MATERIAL_ID, branch_id: BRANCH_ID, name: 'Synthetic Flour', is_active: true, code: 'QA-RM' };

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

async function mockInventoryBackend(page: Page, fiscal=false) {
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
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(single ? branch : [branch]) });
    }
    if (path.endsWith('/raw_materials')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(single ? material : [material]),
      });
    }
    if (path.endsWith('/warehouses')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify((url.searchParams.get('id') ? [{ id: SECOND_WAREHOUSE, branch_id: BRANCH_ID, name: 'Synthetic Warehouse B', is_active: true }] : [{ id: WAREHOUSE_ID, branch_id: BRANCH_ID, name: 'Synthetic Warehouse A', is_active: true }, { id: SECOND_WAREHOUSE, branch_id: BRANCH_ID, name: 'Synthetic Warehouse B', is_active: true }])) });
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
    if (path.endsWith('/rpc/get_raw_material_stock_summary')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: MATERIAL_ID, raw_material_id: MATERIAL_ID, branch_id: BRANCH_ID, quantity: 16, avg_cost: 3, min_stock: 0, raw_material: material, branch, price_source: 'pricing', priced_at: null, reference_number: null }]) });
    if (path.endsWith('/rpc/get_fiscal_count_document_state')) return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(fiscal?{success:true,mode:'fiscal',ready:true,business_date:'2027-01-01'}:{success:true,mode:'legacy'})});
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

test('explicit raw warehouse draft handoff mobile WebKit scroll layout', async ({ page }) => {
  await mockInventoryBackend(page);
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/create_stock_count`, async route => {
    await delayed;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, stock_count_id: 'synthetic-draft' }) });
  });
  const writes: { path: string; body: unknown }[] = [];
  page.on('request', request => {
    if (/\/rpc\/(create_stock_count|adjust_raw_stock|submit_stock_count|approve_stock_count|apply_stock_count)$/.test(new URL(request.url()).pathname)) {
      writes.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() });
    }
  });
  await login(page);
  await page.goto('/#/raw-materials/stock');
  await page.locator('button[title="تسوية رصيد مادة خام"]:visible, button[title="Adjust Raw Material Stock"]:visible').click();
  const selection = page.getByTestId('raw-adjustment-warehouse');
  await expect(selection).toHaveValue('');
  await expect(page.getByTestId('raw-adjustment-open-count')).toBeDisabled();
  await selection.selectOption(SECOND_WAREHOUSE);
  await page.getByTestId('raw-adjustment-open-count').click();
  await expect(page).toHaveURL(/#\/stock-counts$/);
  await expect(page.getByTestId('raw-adjustment-count-context')).toBeVisible();
  const count = page.getByRole('spinbutton').first();
  await expect(count).toHaveValue('');
  expect(writes).toEqual([]);
  await count.fill('0');
  await page.getByRole('button', { name: /حفظ المسودة|Save Draft/ }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({ path: '/rest/v1/rpc/create_stock_count', body: { p_branch_id: BRANCH_ID, p_warehouse_id: SECOND_WAREHOUSE, p_count_type: 'partial', p_items: [{ raw_material_id: MATERIAL_ID, counted_quantity: 0 }] } });
  const panel = page.getByTestId('modal-panel');
  await expect(panel.getByRole('button', { name: /إلغاء|Cancel/ })).toBeDisabled();
  await panel.getByRole('button', { name: 'Close' }).click();
  await panel.getByRole('button', { name: 'Close' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('raw-adjustment-count-context')).toBeVisible();
  await expect(panel.getByRole('status')).toContainText(/انتظر نتيجة الطلب قبل الإغلاق|Wait for the result before closing/);
  await expect(panel.getByRole('button', { name: /حفظ المسودة|Save Draft/ })).toBeDisabled();
  expect(writes).toHaveLength(1);
  release();
  await expect(page.getByTestId('raw-adjustment-count-context')).not.toBeVisible();
  expect(writes).toHaveLength(1);
});

test('receipt-era raw count draft uses dated operation through actual handoff',async({page})=>{
 await mockInventoryBackend(page,true);
 const writes:{path:string;body:unknown}[]=[];
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/process_fiscal_count_document_action`,async route=>{
  await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:true,stock_count_id:'synthetic-fiscal-draft',replay:false})});
 });
 page.on('request',request=>{
  if(/\/rpc\/(create_stock_count|process_fiscal_count_document_action|adjust_raw_stock|submit_stock_count|approve_stock_count|apply_stock_count)$/.test(new URL(request.url()).pathname))writes.push({path:new URL(request.url()).pathname,body:request.postDataJSON()});
 });
 await login(page);await page.goto('/#/raw-materials/stock');
 await page.locator('button[title="تسوية رصيد مادة خام"]:visible, button[title="Adjust Raw Material Stock"]:visible').click();
 await page.getByTestId('raw-adjustment-warehouse').selectOption(SECOND_WAREHOUSE);
 await page.getByTestId('raw-adjustment-open-count').click();
 await page.getByRole('spinbutton').first().fill('3');
 await page.getByRole('button',{name:/حفظ المسودة|Save Draft/}).click();
 await expect.poll(()=>writes.length).toBe(1);
 await expect(page.getByTestId('raw-adjustment-count-context')).not.toBeVisible();
 expect(writes).toEqual([{path:'/rest/v1/rpc/process_fiscal_count_document_action',body:expect.objectContaining({p_action:'create',p_branch_id:BRANCH_ID,p_warehouse_id:SECOND_WAREHOUSE,p_count_type:'partial',p_business_date:'2027-01-01',p_operation_id:expect.any(String),p_items:[expect.objectContaining({raw_material_id:MATERIAL_ID,counted_quantity:3})]})}]);
});
