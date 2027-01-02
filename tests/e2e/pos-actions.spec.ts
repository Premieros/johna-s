import { expect, test, type Page } from '@playwright/test';
import { mockSupabaseRealtime } from './mock-supabase-realtime';

const SUPABASE_ORIGIN = process.env.VITE_SUPABASE_URL || 'https://azzdesuowpdcoflmyezn.supabase.co';
const TEST_USER_ID = '00000000-0000-0000-0000-000000000001';
const BRANCH_ID = '00000000-0000-0000-0000-000000000010';
const SECOND_BRANCH_ID = '00000000-0000-0000-0000-000000000011';
const PRODUCT_ID = '00000000-0000-0000-0000-000000000020';
const WAREHOUSE_ID = '00000000-0000-0000-0000-000000000030';
const TABLE_ID = '00000000-0000-0000-0000-000000000040';
const SHIFT_ID = '00000000-0000-0000-0000-000000000050';
const ORDER_ID = '00000000-0000-0000-0000-000000000060';
const ORDER_ITEM_ID = '00000000-0000-0000-0000-000000000061';
const SEND_ID = '00000000-0000-0000-0000-000000000062';

const fakeUser = { id: TEST_USER_ID, email: 'e2e@example.test', full_name: 'E2E Admin', role: 'super_admin', is_active: true, branch_id: BRANCH_ID, created_at: new Date().toISOString() };
const branches = [
  { id: BRANCH_ID, name: 'E2E Branch', name_en: 'E2E Branch', is_active: true },
  { id: SECOND_BRANCH_ID, name: 'Second Branch', name_en: 'Second Branch', is_active: true },
];
const product = { id: PRODUCT_ID, branch_id: BRANCH_ID, name: 'E2E Burger', name_en: 'E2E Burger', sku: 'E2E-001', barcode: '628000000020', sale_price: 100, product_type: 'simple', category_id: null, is_active: true, low_stock_threshold: 5 };
const diningTable = { id: TABLE_ID, branch_id: BRANCH_ID, area_id: null, name: 'Table 1', capacity: 4, status: 'vacant', shape: 'square', layout: { x: 0, y: 0, w: 120, h: 120 }, is_active: true, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };

let rpcCalls: string[] = [];
let rpcPayloads: Record<string, unknown[]> = {};

function base64Url(value: unknown) { return Buffer.from(JSON.stringify(value)).toString('base64url'); }
function makeSession() {
  const accessToken = [base64Url({ alg: 'none', typ: 'JWT' }), base64Url({ aud: 'authenticated', role: 'authenticated', sub: TEST_USER_ID, email: fakeUser.email, exp: Math.floor(Date.now() / 1000) + 3600 }), 'e2e-signature'].join('.');
  return { access_token: accessToken, refresh_token: 'e2e-refresh-token', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user: { id: TEST_USER_ID, aud: 'authenticated', role: 'authenticated', email: fakeUser.email, user_metadata: {}, app_metadata: {} } };
}

async function mockPosBackend(page: Page) {
  await mockSupabaseRealtime(page);
  rpcCalls = [];
  rpcPayloads = {};
  const session = makeSession();
  let currentOrder: Record<string, unknown> | null = null;
  let currentItems: Array<Record<string, unknown>> = [];
  let sentQuantity = 0;

  const orderRow = () => currentOrder || {
    id: ORDER_ID,
    branch_id: BRANCH_ID,
    order_number: 'E2E-001',
    order_type: 'takeaway',
    table_id: null,
    customer_id: null,
    guest_count: null,
    notes: null,
    status: 'open',
    cashier_id: TEST_USER_ID,
    subtotal: currentItems.reduce((sum, item) => sum + Number(item.total || item.quantity || 0) * (item.total ? 1 : 100), 0),
    discount_amount: 0,
    discount_type: 'amount',
    tax_amount: 0,
    total: currentItems.reduce((sum, item) => sum + Number(item.total || item.quantity || 0) * (item.total ? 1 : 100), 0),
    inventory_warehouse_id: WAREHOUSE_ID,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  await page.route(`${SUPABASE_ORIGIN}/auth/v1/**`, async (route) => {
    const url = route.request().url();
    if (url.includes('/auth/v1/user')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(session.user) });
    if (url.includes('/auth/v1/token')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(session) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/users**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([fakeUser]) }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/products**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([product]) }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/customers**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/categories**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/branches**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(branches) }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/branch_online_pricing**`, async (r) =>
    r.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ branch_id: BRANCH_ID, enabled: true, markup_percent: 26 }) }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/settings**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ currency: 'EGP', tax_enabled: false, tax_rate: 0 }) }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/warehouses**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: WAREHOUSE_ID, branch_id: BRANCH_ID, is_active: true }]) }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/inventory**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ product_id: PRODUCT_ID, quantity: 20 }]) }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/product_components**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/dining_tables**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([diningTable]) }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/orders**`, async (r) => {
    const accept = r.request().headers()['accept'] || '';
    const wantsObject = accept.includes('vnd.pgrst.object');
    if (!currentOrder) return r.fulfill({ status: 200, contentType: 'application/json', body: wantsObject ? 'null' : '[]' });
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(wantsObject ? currentOrder : [currentOrder]) });
  });
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/order_items**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(currentOrder ? currentItems.map((item, index) => ({
    id: index === 0 ? ORDER_ITEM_ID : `00000000-0000-0000-0000-${String(70 + index).padStart(12, '0')}`,
    order_id: ORDER_ID,
    product_id: item.product_id || PRODUCT_ID,
    unit_name: item.unit_name || 'piece',
    quantity: Number(item.quantity || 1),
    unit_price: Number(item.unit_price || 100),
    discount_amount: Number(item.discount_amount || 0),
    modifier_option_ids: item.modifier_option_ids || [],
    notes: item.notes || null,
  })) : []) }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/order_kitchen_sends**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(sentQuantity > 0 ? [{
    id: SEND_ID,
    branch_id: BRANCH_ID,
    order_id: ORDER_ID,
    order_item_id: ORDER_ITEM_ID,
    sent_at: new Date().toISOString(),
    sent_by: TEST_USER_ID,
    sent_quantity: sentQuantity,
  }] : []) }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/kitchen_sends**`, async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/**`, async (r) => {
    const name = new URL(r.request().url()).pathname.split('/').pop() || '';
    rpcCalls.push(name);
    let requestPayload: Record<string, unknown> = {};
    try { requestPayload = JSON.parse(r.request().postData() || '{}') as Record<string, unknown>; } catch { requestPayload = {}; }
    rpcPayloads[name] = [...(rpcPayloads[name] || []), requestPayload];
    if (name === 'get_login_email') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, email: fakeUser.email }) });
    if (name === 'record_login_success' || name === 'record_login_failure') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
    if (name === 'get_active_shift') return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        open: true,
        shared: true,
        shift: {
          id: SHIFT_ID,
          branch_id: BRANCH_ID,
          cashier_id: TEST_USER_ID,
          opened_at: new Date().toISOString(),
          opening_amount: 0,
          expected: 0,
        },
      }),
    });
    if (name === 'get_pos_product_availability') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ product_id: PRODUCT_ID, available_quantity: 20, is_available: true }]) });
    if (name === 'get_pos_cart_product_availability') {
      const items = Array.isArray(requestPayload.p_items) ? requestPayload.p_items as Array<{ product_id?: string; quantity?: number }> : [];
      const reserved = items
        .filter((item) => item.product_id === PRODUCT_ID)
        .reduce((sum, item) => sum + Number(item.quantity || 0), 0);
      const available = Math.max(0, 20 - reserved);
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ product_id: PRODUCT_ID, available_quantity: available, is_available: available > 0 }]) });
    }
    if (name === 'get_pos_order_operator_labels') return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    if (name === 'create_order' || name === 'update_order') {
      const nextItems = Array.isArray(requestPayload.p_items) ? requestPayload.p_items as Array<Record<string, unknown>> : currentItems;
      currentItems = nextItems;
      currentOrder = {
        ...orderRow(),
        id: ORDER_ID,
        order_number: 'E2E-001',
        branch_id: BRANCH_ID,
        status: 'open',
        cashier_id: TEST_USER_ID,
        inventory_warehouse_id: WAREHOUSE_ID,
        subtotal: currentItems.reduce((sum, item) => sum + Number(item.quantity || 1) * Number(item.unit_price || 100), 0),
        total: currentItems.reduce((sum, item) => sum + Number(item.quantity || 1) * Number(item.unit_price || 100), 0),
      };
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, id: ORDER_ID, order_id: ORDER_ID, order_number: 'E2E-001' }) });
    }
    if (name === 'send_to_kitchen') {
      sentQuantity = Math.max(1, currentItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0));
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          id: SEND_ID,
          order_id: ORDER_ID,
          order_number: 'E2E-001',
          warehouse_id: WAREHOUSE_ID,
          sent: [{
            send_id: SEND_ID,
            order_item_id: ORDER_ITEM_ID,
            product_id: PRODUCT_ID,
            product_name: product.name,
            unit_name: 'piece',
            station_code: 'kitchen',
            quantity: sentQuantity,
            unit_price: 100,
            discount_amount: 0,
            bonus_quantity: 0,
            total: sentQuantity * 100,
            notes: null,
            modifiers: [],
          }],
          items_sent_count: 1,
          all_sent: true,
        }),
      });
    }
    if (name === 'get_order_settlement_preview') {
      const quantity = Math.max(1, sentQuantity);
      const total = quantity * 100;
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          order_id: ORDER_ID,
          branch_id: BRANCH_ID,
          warehouse_id: WAREHOUSE_ID,
          order_status: 'open',
          items: [{
            product_id: PRODUCT_ID,
            unit_name: 'piece',
            quantity,
            unit_price: 100,
            discount_amount: 0,
            bonus_quantity: 0,
            total,
            modifier_option_ids: [],
            notes: null,
            order_item_id: ORDER_ITEM_ID,
          }],
          subtotal: total,
          discount_amount: 0,
          discount_type: 'amount',
          tax_amount: 0,
          total,
          pending_quantity: quantity,
          unsent_quantity: 0,
          has_payable_items: true,
        }),
      });
    }
    if (name === 'next_fiscal_pos_sale_number') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, number: 'E2E-INV-001' }) });
    if (name === 'process_sale_idempotent') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, sale_id: 'e2e-sale-id', invoice_number: 'E2E-INV-001', order_completed: true, idempotent_replay: false }) });
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, id: ORDER_ID, order_id: ORDER_ID, order_number: 'E2E-001', sale_id: 'e2e-sale-id' }) });
  });
}

async function login(page: Page) {
  await page.goto('/#/login');
  await page.locator('#login-username').fill('e2e-admin');
  await page.locator('#login-pin').fill('1234');
  await page.locator('form').getByRole('button', { name: /دخول|تسجيل الدخول|Sign in/i }).click();
  await expect(page).toHaveURL(/#\/dashboard$/);
}

async function openPosFromSidebar(page: Page) {
  const operations = page.getByTestId('nav-group-entry-operations');
  await expect(operations).toHaveAttribute('aria-expanded', 'false');
  await operations.click();
  const posLink = page.getByTestId('sidebar-nav-item-pos');
  await expect(posLink).toBeVisible({ timeout: 10000 });
  await posLink.click();
  await expect(page).toHaveURL(/#\/pos$/);
}

async function addProduct(page: Page) {
  await page.waitForLoadState('networkidle');
  const productCard = page.getByTestId(`pos-product-card-${PRODUCT_ID}`);
  await expect(productCard.getByText('E2E Burger', { exact: true })).toBeVisible({ timeout: 10000 });
  const addButton = productCard.getByRole('button', { name: /^(إضافة|Add)$/i });
  await expect(addButton).toBeEnabled({ timeout: 10000 });
  await addButton.click({ timeout: 10000 });
  await page.getByTestId('pos-product-config-modal').getByRole('button', { name: /^(إضافة|Add)$/i }).click();
  await expect(page.getByTestId(`pos-cart-qty-${PRODUCT_ID}`)).toHaveText('1', { timeout: 10000 });
  expect(rpcCalls).not.toContain('get_pos_cart_product_availability');
  await expect(addButton).toBeEnabled({ timeout: 10000 });
}

async function sendCurrentOrderToKitchen(page: Page) {
  await page.getByTestId('pos-action-send-kitchen').click();
  await expect(page.getByText(/إرسال للمطبخ \(1\)|Sent to kitchen \(1\)/i)).toBeVisible({ timeout: 10000 });
  await expect.poll(() => rpcCalls.includes('send_to_kitchen'), { timeout: 10000 }).toBe(true);
  await expect(page.getByTestId('pos-action-pay')).toBeVisible({ timeout: 10000 });
}

function tableButton(page: Page) {
  return page.getByRole('button', { name: new RegExp(diningTable.name, 'i') });
}

test.describe('POS action-level', () => {
  test.beforeEach(async ({ page }) => {
    await mockPosBackend(page);
    await login(page);
    await openPosFromSidebar(page);
    await page.getByTestId('pos-action-new-order').click();
    await expect(page.getByTestId('pos-tables-landing-actions')).toBeVisible({ timeout: 15000 });
    await expect(tableButton(page)).toBeVisible({ timeout: 10000 });
    await expect(page.locator('body')).not.toHaveText(/Error Loading Data|خطأ في تحميل البيانات/i);
  });

  test('device drain review strictly reads current browser queues and never claims the branch drained', async ({page})=>{
    const acknowledgments:unknown[]=[];
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/register_fiscal_offline_device`,async r=>r.fulfill({json:{success:true,device_reference:'qa-device',branch_id:BRANCH_ID,registered_only:true,offline_lease_enforced:false,ready:false}}));
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_fiscal_offline_device_barriers`,async r=>r.fulfill({json:{success:true,branch_id:BRANCH_ID,rows:[{barrier_reference:'qa-barrier',period_start:'2026-12-01',through_date:'2026-12-31',roster_changed:false}],local_queues_frozen:false,ready:false}}));
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/ack_fiscal_offline_drain`,async r=>{acknowledgments.push(r.request().postDataJSON());return r.fulfill({json:{success:true,ack_reference:'qa-ack',unresolved_count:3,verified_receipt_count:0,receipt_candidate_count:0,local_candidate_clear:false,local_queues_frozen:false,receipt_payload_verified:false,whole_branch_verified:false,ready:false}});});
    await page.evaluate(()=>localStorage.setItem('pos_offline_sales_queue_v1','{broken'));
    await page.getByRole('button',{name:/^(المزيد|More)$/}).click();
    await page.getByTestId('pos-offline-drain-open').click();
    const dialog=page.getByTestId('pos-offline-drain-review');await expect(dialog).toBeVisible();
    await dialog.getByRole('button',{name:/تسجيل الجهاز|Register device/}).click();
    await dialog.getByRole('combobox').selectOption('qa-barrier');
    await dialog.getByRole('button',{name:/فحص الطوابير وإرسال النتيجة|Inspect queues and report/}).click();
    await expect(dialog.getByRole('alert')).toHaveText(/تعذر فحص الطوابير|Local queues could not be inspected/);expect(acknowledgments).toHaveLength(0);
    await page.evaluate(async branch=>{
      localStorage.setItem('pos_offline_sales_queue_v1',JSON.stringify([{localId:'old-local',synced:true,payload:{p_branch_id:branch,p_client_operation_key:'sale:old-legacy-key-123'}}]));
      await new Promise<void>((resolve,reject)=>{const req=indexedDB.open('premier_pos_offline_db',3);req.onerror=()=>reject(req.error);req.onupgradeneeded=()=>{for(const name of ['sales_queue','orders_queue'])if(!req.result.objectStoreNames.contains(name))req.result.createObjectStore(name,{keyPath:'id'});};req.onsuccess=()=>{const db=req.result,tx=db.transaction(['sales_queue','orders_queue'],'readwrite');tx.objectStore('sales_queue').put({id:'qa-blocked-sale',status:'blocked',payload:{p_branch_id:branch,p_client_operation_key:'sale:qa-blocked-1234'}});tx.objectStore('orders_queue').put({id:'qa-hold',status:'pending',payload:{branch_id:branch}});tx.oncomplete=()=>{db.close();resolve();};tx.onabort=()=>{db.close();reject(tx.error);};};});
    },BRANCH_ID);
    await dialog.getByRole('button',{name:/فحص الطوابير وإرسال النتيجة|Inspect queues and report/}).click();
    await expect(dialog.getByRole('status')).toHaveText(/الحركات المعلقة أو غير المثبتة|Pending or unverified movements/);
    expect(acknowledgments).toHaveLength(1);expect(acknowledgments[0]).toMatchObject({p_branch_id:BRANCH_ID,p_barrier_reference:'qa-barrier',p_counts:[1,0,1,0,1],p_receipt_candidates:[]});
    await expect(dialog.getByRole('status')).toHaveText(/اعتماد كل الأجهزة غير مثبت|Complete device coverage remains unverified/);
    await dialog.getByRole('button',{name:/إغلاق النافذة|Close dialog/}).click();await expect(dialog).toHaveCount(0);
  });




  test('confirmed browser outbox cleanup loses local provenance after reload but does not certify the branch', async ({page})=>{
    const operationKey='sale:qa-cleanup-123456',rowId='qa-confirmed-delete';
    const posted:unknown[]=[],acks:unknown[]=[];
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/process_offline_sale_idempotent`,async r=>{
      posted.push(r.request().postDataJSON());
      // Synthetic transport response only; this test does not certify a real server receipt or original workday.
      return r.fulfill({json:{success:true,sale_id:'00000000-0000-0000-0000-000000000999'}});
    });
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/register_fiscal_offline_device`,async r=>r.fulfill({json:{success:true,device_reference:'qa-device',branch_id:BRANCH_ID,registered_only:true,offline_lease_enforced:false,ready:false}}));
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_fiscal_offline_device_barriers`,async r=>r.fulfill({json:{success:true,branch_id:BRANCH_ID,rows:[{barrier_reference:'qa-barrier',period_start:'2026-12-01',through_date:'2026-12-31',roster_changed:false}],local_queues_frozen:false,ready:false}}));
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/ack_fiscal_offline_drain`,async r=>{acks.push(r.request().postDataJSON());return r.fulfill({json:{success:true,ack_reference:'qa-ack',unresolved_count:0,verified_receipt_count:0,receipt_candidate_count:0,local_candidate_clear:true,local_queues_frozen:false,receipt_payload_verified:false,whole_branch_verified:false,ready:false}});});
    await page.evaluate(async ({branch,actor,warehouse,shift,key,id})=>{
      window.dispatchEvent(new Event('offline'));
      await new Promise<void>((resolve,reject)=>{const req=indexedDB.open('premier_pos_offline_db',3);req.onerror=()=>reject(req.error);req.onupgradeneeded=()=>{for(const name of ['sales_queue','orders_queue'])if(!req.result.objectStoreNames.contains(name))req.result.createObjectStore(name,{keyPath:'id'});};req.onsuccess=()=>{const db=req.result,tx=db.transaction('sales_queue','readwrite');tx.objectStore('sales_queue').put({id,client_id:key,status:'pending',retry_count:0,created_by_user_id:actor,created_at:new Date().toISOString(),invoice_number:'INV-QA-001',payload:{p_branch_id:branch,p_warehouse_id:warehouse,p_shift_id:shift,p_invoice_number:'INV-QA-001',p_client_operation_key:key,p_paid_amount:40,p_payment_method:'cash'}});tx.oncomplete=()=>{db.close();resolve();};tx.onabort=()=>{db.close();reject(tx.error);};};});
    },{branch:BRANCH_ID,actor:TEST_USER_ID,warehouse:WAREHOUSE_ID,shift:SHIFT_ID,key:operationKey,id:rowId});
    const stored=()=>page.evaluate(id=>new Promise<boolean>((resolve,reject)=>{const req=indexedDB.open('premier_pos_offline_db',3);req.onerror=()=>reject(req.error);req.onsuccess=()=>{const db=req.result,tx=db.transaction('sales_queue','readonly'),get=tx.objectStore('sales_queue').get(id);tx.oncomplete=()=>{db.close();resolve(Boolean(get.result));};tx.onabort=()=>{db.close();reject(tx.error);};};}),rowId);
    expect(await stored()).toBe(true);
    await page.evaluate(()=>window.dispatchEvent(new Event('online')));
    await expect.poll(()=>posted.length,{timeout:15000}).toBe(1);
    expect(posted[0]).toMatchObject({p_client_operation_key:operationKey,p_branch_id:BRANCH_ID,p_reconcile_only:false});
    // Only application sync removes the row; the test never deletes it.
    await expect.poll(stored,{timeout:15000}).toBe(false);
    await page.reload();
    await expect(page.getByTestId('pos-offline-drain-open')).toBeHidden();
    expect(await stored()).toBe(false);
    await page.getByRole('button',{name:/^(المزيد|More)$/}).click();
    await page.getByTestId('pos-offline-drain-open').click();
    const dialog=page.getByTestId('pos-offline-drain-review');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button',{name:/تسجيل الجهاز|Register device/}).click();
    await dialog.getByRole('combobox').selectOption('qa-barrier');
    await dialog.getByRole('button',{name:/فحص الطوابير وإرسال النتيجة|Inspect queues and report/}).click();
    await expect(dialog.getByRole('status')).toHaveText(/اعتماد كل الأجهزة غير مثبت|Complete device coverage remains unverified/);
    expect(acks).toHaveLength(1);
    expect(acks[0]).toMatchObject({p_branch_id:BRANCH_ID,p_barrier_reference:'qa-barrier',p_counts:[0,0,0,0,0],p_receipt_candidates:[]});
    expect(posted).toHaveLength(1);
  });

  test('table landing uses full width without cart; Online opens direct quick-order workspace', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const landing = page.getByTestId('pos-tables-workspace');
    await expect(landing).toBeVisible();
    await expect(page.getByTestId('pos-catalog-shell')).toHaveCount(0);
    await expect(page.getByTestId('pos-mobile-order-sheet')).toHaveCount(0);
    await expect(page.getByTestId('pos-tables-start-online')).toBeVisible();
    const width = await landing.evaluate((el) => el.getBoundingClientRect().width);
    expect(width).toBeGreaterThan(1200);

    await page.getByTestId('pos-tables-start-online').click();
    await expect(landing).toBeHidden();
    await expect(page.getByTestId('pos-catalog-shell')).toBeVisible();
    await expect(page.getByTestId('pos-mobile-order-sheet')).toBeVisible();
    await expect(page.getByTestId('pos-product-card-' + PRODUCT_ID)).toBeVisible();

    await page.getByTestId('pos-action-new-order').click();
    await expect(page.getByTestId('pos-tables-workspace')).toBeVisible();
    await expect(page.getByTestId('pos-catalog-shell')).toHaveCount(0);
    await expect(page.getByTestId('pos-mobile-order-sheet')).toHaveCount(0);
  });

  test('phone product dialog keeps actions visible while long contents scroll', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId('pos-start-quick-order').click();
    const card = page.getByTestId('pos-product-card-'+PRODUCT_ID);
    await card.getByRole('button', { name: /^(إضافة|Add)$/i }).click();
    const modal = page.getByTestId('pos-product-config-modal');
    await expect(modal).toBeVisible();
    const body = modal.locator('.overflow-y-auto');
    await body.evaluate((element) => {
      const spacer = document.createElement('div');
      spacer.style.height = '2200px';
      element.appendChild(spacer);
    });
    const bounds = await body.boundingBox();
    if (!bounds) throw new Error('Product dialog scroll body missing');
    await page.mouse.move(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
    await page.mouse.wheel(0,500);
    await expect.poll(() => body.evaluate(element=>element.scrollTop)).toBeGreaterThan(100);
    const confirm = modal.getByRole('button', { name: /^(إضافة|Add)$/i });
    await expect(confirm).toBeInViewport();
    await expect(modal.getByRole('button', { name: /^(إغلاق|Close)$/i })).toBeInViewport();
    await confirm.click();
    await expect(modal).toBeHidden();
    await page.getByTestId('pos-mobile-nav-order').click();
    await expect(page.getByTestId('pos-mobile-order-sheet')).toBeVisible();
  });

  test('starts quick pickup, adds product, changes quantity, sends to kitchen, and opens payment', async ({ page }) => {
    await page.getByTestId('pos-start-quick-order').click();
    await addProduct(page);
    await page.getByTestId(`pos-cart-qty-increase-${PRODUCT_ID}`).click();
    await expect(page.getByTestId(`pos-cart-qty-${PRODUCT_ID}`)).toHaveText('2');
    await expect(page.getByTestId('pos-action-pay')).toHaveCount(0);
    await sendCurrentOrderToKitchen(page);
    await page.getByTestId('pos-action-pay').click();
    await expect(page.getByTestId('pos-payment-confirm')).toBeVisible();
    await expect(page.getByTestId('pos-payment-method-cash')).toBeVisible();
  });

  test('keeps the rebuilt mobile POS dock, order sheet, totals, and payment usable on a small phone', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.getByTestId('pos-start-quick-order').click();

    await expect(page.getByTestId('pos-mobile-command-dock')).toBeVisible();
    const productCard = page.getByTestId(`pos-product-card-${PRODUCT_ID}`);
    await productCard.getByRole('button', { name: /^(إضافة|Add)$/i }).click();
    await page.getByTestId('pos-product-config-modal').getByRole('button', { name: /^(إضافة|Add)$/i }).click();

    await page.getByTestId('pos-mobile-nav-order').click();
    await expect(page.getByTestId('pos-mobile-order-sheet')).toBeVisible();
    await expect(page.locator(`[data-testid="pos-cart-qty-${PRODUCT_ID}"]:visible`)).toHaveText('1');
    await expect(page.locator('[data-testid="pos-total-value"]:visible')).toContainText('100');

    const sheet = page.getByTestId('pos-mobile-order-sheet-panel');
    const sheetBounds = await sheet.boundingBox();
    expect(sheetBounds).not.toBeNull();
    expect(sheetBounds!.x).toBeGreaterThanOrEqual(0);
    expect(sheetBounds!.x + sheetBounds!.width).toBeLessThanOrEqual(361);

    await page.getByTestId('pos-mobile-order-close').click();
    await expect(page.getByTestId('pos-mobile-order-sheet')).toBeHidden();

    await expect(page.getByTestId('pos-action-pay')).toHaveCount(0);
    await sendCurrentOrderToKitchen(page);
    await page.getByTestId('pos-action-pay').click();

    await expect(page.getByTestId('pos-mobile-order-sheet')).toBeVisible();
    await expect(page.getByTestId('pos-payment-panel')).toBeVisible();
    await expect(page.getByTestId('pos-payment-method-cash')).toBeVisible();
    await expect(page.getByTestId('pos-payment-confirm')).toBeVisible();

    const checkoutBounds = await page.getByTestId('pos-payment-confirm').boundingBox();
    expect(checkoutBounds).not.toBeNull();
    expect(checkoutBounds!.x).toBeGreaterThanOrEqual(0);
    expect(checkoutBounds!.x + checkoutBounds!.width).toBeLessThanOrEqual(361);

    const widths = await page.evaluate(() => ({
      viewport: window.innerWidth,
      document: document.documentElement.scrollWidth,
      dockBottom: Math.round(
        window.innerHeight - (document.querySelector('[data-testid="pos-mobile-command-dock"]')?.getBoundingClientRect().bottom || 0),
      ),
    }));
    expect(widths.document).toBeLessThanOrEqual(widths.viewport + 1);
    expect(Math.abs(widths.dockBottom)).toBeLessThanOrEqual(1);

    await page.getByTestId('pos-payment-method-cash').click();
    await page.getByTestId('pos-payment-confirm').click();
    await expect.poll(() => rpcCalls.includes('process_sale_idempotent'), { timeout: 10000 }).toBe(true);
  });

  test('keeps fullscreen POS inside compact, standard, and large phone widths', async ({ page }) => {
    for (const viewport of [
      { width: 320, height: 720 },
      { width: 390, height: 844 },
      { width: 430, height: 932 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(page.getByTestId('pos-workspace')).toBeVisible();
      await expect(page.getByTestId('pos-mobile-command-dock')).toBeVisible();

      const metrics = await page.evaluate(() => ({
        viewport: window.innerWidth,
        document: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
      }));
      expect(metrics.document).toBeLessThanOrEqual(metrics.viewport + 1);
      expect(metrics.body).toBeLessThanOrEqual(metrics.viewport + 1);
    }
  });

  test('shares the active branch between fullscreen POS and the global header selector', async ({ page }) => {
    await page.getByLabel(/المزيد|More/i).click();
    const posBranchSelector = page.locator('select').filter({ has: page.locator(`option[value="${SECOND_BRANCH_ID}"]`) });
    await expect(posBranchSelector).toHaveValue(BRANCH_ID);
    await posBranchSelector.selectOption(SECOND_BRANCH_ID);

    await page.goto('/#/dashboard');
    await expect(page.getByTestId('branch-indicator')).toContainText('Second Branch');
    await page.getByTestId('branch-indicator').click();
    await page.getByTestId(`branch-option-${BRANCH_ID}`).click();
    await expect(page.getByTestId('branch-indicator')).toContainText('E2E Branch');

    await openPosFromSidebar(page);
    await page.getByLabel(/المزيد|More/i).click();
    await expect(page.locator('select').filter({ has: page.locator(`option[value="${SECOND_BRANCH_ID}"]`) })).toHaveValue(BRANCH_ID);
  });

  test('vacant table starts a dine-in order directly from the landing floor', async ({ page }) => {
    await tableButton(page).click();
    await expect(page.getByText('E2E Burger', { exact: true }).first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId('pos-tables-landing-actions')).toBeHidden();
  });

  test('drive-thru captures plate and starts the order action', async ({ page }) => {
    await page.getByTestId('pos-tables-start-drive-thru').click();
    await page.getByTestId('pos-drive-thru-plate').fill('ABC-1234');
    await page.getByTestId('pos-drive-thru-customer').fill('Drive Customer');
    await page.getByTestId('pos-drive-thru-people').fill('2');
    await page.getByTestId('pos-drive-thru-start').click();
    await expect(page.getByTestId('pos-drive-thru-plate')).toBeHidden();
    await expect(page.getByRole('button', { name: /E2E Burger/i })).toBeVisible({ timeout: 10000 });
  });

  test('delivery captures phone and address and starts the order action', async ({ page }) => {
    await page.getByTestId('pos-tables-start-delivery').click();
    await page.getByTestId('pos-delivery-phone').fill('01000000000');
    await page.getByTestId('pos-delivery-address').fill('E2E Address');
    await page.getByTestId('pos-delivery-notes').fill('Leave at door');
    await page.getByTestId('pos-delivery-start').click();
    await expect(page.getByTestId('pos-delivery-phone')).toBeHidden();
    await expect(page.getByRole('button', { name: /E2E Burger/i })).toBeVisible({ timeout: 10000 });
  });

  test('discount action changes the order total', async ({ page }) => {
    await page.getByTestId('pos-start-quick-order').click();
    await addProduct(page);
    await expect(page.getByTestId('pos-total-value')).toContainText('100');
    await page.getByTestId('pos-action-discount').click();
    await expect(page.getByTestId('pos-discount-editor')).toBeVisible();
    await page.getByTestId('pos-discount-percent').click();
    await page.getByTestId('pos-discount-input').fill('10');
    await expect(page.getByTestId('pos-discount-value')).toContainText('10');
    await expect(page.getByTestId('pos-total-value')).toContainText('90');
  });

  test('hold action persists the order and changes it to held', async ({ page }) => {
    await page.getByTestId('pos-start-quick-order').click();
    await addProduct(page);
    await page.getByTestId('pos-action-hold').click();
    await expect(page.getByTestId('pos-action-hold')).toBeVisible();
    await expect.poll(() => rpcCalls.includes('create_order'), { timeout: 10000 }).toBe(true);
    await expect.poll(() => rpcCalls.includes('set_order_status'), { timeout: 10000 }).toBe(true);
    const statusPayload = (rpcPayloads.set_order_status?.[0] || {}) as { p_status?: string };
    expect(statusPayload.p_status).toBe('held');
  });

  test('send to kitchen sends the selected item and shows the kitchen confirmation', async ({ page }) => {
    await page.getByTestId('pos-start-quick-order').click();
    await addProduct(page);
    await page.getByTestId('pos-action-send-kitchen').click();
    await expect(page.getByText(/إرسال للمطبخ \(1\)|Sent to kitchen \(1\)/i)).toBeVisible({ timeout: 10000 });
    await expect(rpcCalls).toContain('create_order');
    await expect(page.getByTestId('pos-action-send-kitchen')).toBeVisible();
  });

  test('staff shortcut creates and sends a distinct no-table order', async ({ page }) => {
    await expect(page.getByTestId('pos-tables-start-staff')).toBeVisible();
    await page.getByTestId('pos-tables-start-staff').click();
    await addProduct(page);
    await page.getByTestId('pos-action-send-kitchen').click();
    await expect.poll(() => rpcCalls.includes('send_to_kitchen'), { timeout: 10000 }).toBe(true);
    expect(rpcPayloads.create_order?.[0]).toMatchObject({ p_order_type: 'staff', p_table_id: null });
  });

  test('complete sale executes kitchen send, payment confirmation, and idempotent sale RPC', async ({ page }) => {
    await page.getByTestId('pos-start-quick-order').click();
    await addProduct(page);
    await expect(page.getByTestId('pos-action-pay')).toHaveCount(0);
    await sendCurrentOrderToKitchen(page);
    await page.getByTestId('pos-action-pay').click();
    await expect(page.getByTestId('pos-payment-method-cash')).toBeVisible({ timeout: 10000 });
    await page.getByTestId('pos-payment-method-cash').click();
    await page.getByTestId('pos-payment-confirm').click();
    await expect.poll(() => rpcCalls.includes('next_fiscal_pos_sale_number'), { timeout: 10000 }).toBe(true);
    await expect.poll(() => rpcCalls.includes('process_sale_idempotent'), { timeout: 10000 }).toBe(true);
    expect(rpcPayloads.next_fiscal_pos_sale_number?.[0]).toMatchObject({p_branch_id:BRANCH_ID,p_shift_id:SHIFT_ID,p_order_id:ORDER_ID});
    expect(rpcCalls).not.toContain('next_sale_document_number');
    const payload = (rpcPayloads.process_sale_idempotent?.[0] || {}) as { p_client_operation_key?: string; p_status?: string; p_payment_method?: string; p_order_type?: string; p_shift_id?: string };
    expect(payload.p_status).toBe('completed');
    expect(payload.p_payment_method).toBe('cash');
    expect(payload.p_order_type).toBe('takeaway');
    expect(payload.p_shift_id).toBe(SHIFT_ID);
    expect(payload.p_client_operation_key).toMatch(/^sale:/);
  });

  test('refused original workday does not submit another financial sale',async ({page})=>{
    await page.route('**/rest/v1/rpc/next_fiscal_pos_sale_number',r=>r.fulfill({status:200,contentType:'application/json',body:JSON.stringify({success:false,error:'FISCAL_ONLINE_RELOAD_WORKDAY'})}));
    await page.getByTestId('pos-start-quick-order').click();await addProduct(page);await sendCurrentOrderToKitchen(page);
    await page.getByTestId('pos-action-pay').click();await expect(page.getByTestId('pos-payment-method-cash')).toBeVisible({timeout:10000});
    await page.getByTestId('pos-payment-method-cash').click();await page.getByTestId('pos-payment-confirm').click();
    await expect(page.getByText(/انتهى يوم العمل الذي بدأت عليه الفاتورة|The original business day ended/)).toBeVisible({timeout:10000});
    expect(rpcCalls).not.toContain('process_sale_idempotent');
  });

  test('landing actions expose tables-first direct flows and back navigation', async ({ page }) => {
    await expect(page.getByTestId('pos-tables-landing-actions')).toBeVisible();
    await expect(page.getByTestId('pos-start-quick-order')).toBeVisible();
    await expect(page.getByTestId('pos-tables-start-drive-thru')).toBeVisible();
    await expect(page.getByTestId('pos-tables-start-delivery')).toBeVisible();
    await expect(page.getByTestId('pos-tables-active-orders')).toBeVisible();
    await expect(tableButton(page)).toBeVisible();
    await page.getByTestId('pos-tables-start-drive-thru').click();
    await expect(page.getByText(/أدخل رقم اللوحة لبدء الطلب|Enter the plate to start/i)).toBeVisible();
    await expect(page.getByTestId('pos-drive-thru-plate')).toBeVisible();
    await page.getByRole('button', { name: /رجوع|Back/i }).click();
    await expect(page.getByTestId('pos-tables-landing-actions')).toBeVisible();
    await expect(tableButton(page)).toBeVisible();
  });

  test('phone table landing is compact without shrinking table touch targets or desktop controls', async ({ page }) => {
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(page.getByTestId('pos-table-picker-intro')).toBeHidden();
      const geometry = await page.evaluate(() => {
        const header = document.querySelector('[data-testid="pos-table-picker-header"]')!.getBoundingClientRect();
        const grid = document.querySelector('[data-testid="pos-table-grid"]')!.getBoundingClientRect();
        const table = document.querySelector('[data-testid="pos-table-grid"]')!.firstElementChild!.getBoundingClientRect();
        const actions = [...document.querySelectorAll('[data-testid="pos-tables-landing-actions"] button')].map(el => el.getBoundingClientRect());
        return { offset: grid.top - header.top, tableWidth: table.width, tableHeight: table.height,
          actionHeights: actions.map(r => r.height), actionWidths: actions.map(r => r.width), actionTops: actions.map(r => r.top),
          viewport: window.innerWidth, scroll: document.documentElement.scrollWidth };
      });
      console.info('PHONE_TABLE_GEOMETRY', width, JSON.stringify(geometry));
      expect(geometry.offset).toBeLessThanOrEqual(170);
      expect(geometry.tableWidth).toBeGreaterThanOrEqual(130);
      expect(geometry.tableHeight).toBeGreaterThanOrEqual(132);
      expect(new Set(geometry.actionTops).size).toBe(1);
      expect(geometry.actionHeights).toHaveLength(6);
      expect(geometry.actionHeights.every(h => h >= 44)).toBe(true);
      expect(geometry.actionWidths.every(w => w >= 44)).toBe(true);
      expect(geometry.scroll).toBeLessThanOrEqual(geometry.viewport + 1);
      await expect(page.getByTestId('pos-table-picker-search')).toHaveCSS('height', '40px');
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(page.getByTestId('pos-table-picker-intro')).toBeVisible();
    await expect(page.getByTestId('pos-table-picker-search')).toHaveCSS('height', '44px');
    await expect(page.getByTestId('pos-table-picker-header')).toHaveCSS('padding-top', '12px');
    await expect(page.getByTestId('pos-table-picker-header')).toHaveCSS('padding-left', '16px');
    await expect(page.getByTestId('pos-start-quick-order')).toHaveCSS('flex-direction', 'row');
    await expect(page.getByTestId('pos-start-quick-order')).toHaveCSS('height', '44px');
    await expect(page.getByTestId('pos-start-quick-order')).toHaveCSS('font-size', '12px');
    await expect(page.getByTestId('pos-table-grid')).toHaveCSS('gap', '12px');
  });

  test('phone stations use branch assignments, filter categories, allow Back and global search while desktop stays flat', async ({ page }) => {
    const kitchen = '00000000-0000-0000-0000-000000000080';
    const bar = '00000000-0000-0000-0000-000000000081';
    const food = '00000000-0000-0000-0000-000000000082';
    const drink = '00000000-0000-0000-0000-000000000083';
    const other = '00000000-0000-0000-0000-000000000084';
    const coffeeId = '00000000-0000-0000-0000-000000000085';
    const reads: string[] = [];
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/kitchen_stations**`, async r => {
      reads.push(r.request().url());
      await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([
        { id: kitchen, branch_id: BRANCH_ID, name_ar: 'المطبخ', name_en: 'Kitchen', is_active: true, sort_order: 1 },
        { id: bar, branch_id: BRANCH_ID, name_ar: 'البارستا', name_en: 'Barista', is_active: true, sort_order: 2 },
      ]) });
    });
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/categories**`, async r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([
      { id: food, branch_id: BRANCH_ID, name: 'Food', name_en: 'Food', kitchen_station_id: kitchen },
      { id: drink, branch_id: BRANCH_ID, name: 'Drink', name_en: 'Drink', kitchen_station_id: bar },
      { id: other, branch_id: BRANCH_ID, name: 'Other', name_en: 'Other', kitchen_station_id: null },
    ]) }));
    await page.route(`${SUPABASE_ORIGIN}/rest/v1/products**`, async r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([
      { ...product, category_id: food },
      { ...product, id: coffeeId, category_id: drink, name: 'Coffee', name_en: 'Coffee', sku: 'COFFEE02', barcode: '202', sale_price: 30 },
    ]) }));
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.reload();
    await expect(page.getByTestId('pos-start-quick-order')).toBeVisible();
    await page.getByTestId('pos-start-quick-order').click();
    const flat = page.locator('[data-testid="pos-category-strip"]:visible');
    await expect(flat.getByRole('button', { name: /Food/ })).toBeVisible();
    await expect(flat.getByRole('button', { name: /Drink/ })).toBeVisible();
    expect(reads).toHaveLength(0);
    await expect(page.getByTestId('pos-mobile-station-navigation')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId(`pos-station-${kitchen}`)).toBeVisible();
    expect(reads.every(url => url.includes(`branch_id=eq.${BRANCH_ID}`) && url.includes('is_active=eq.true'))).toBe(true);
    await page.getByTestId(`pos-station-${kitchen}`).click();
    await expect(page.getByTestId(`pos-station-category-${food}`)).toBeVisible();
    await expect(page.getByTestId(`pos-station-category-${drink}`)).toHaveCount(0);
    await page.getByTestId(`pos-station-category-${food}`).click();
    await expect(page.getByTestId(`pos-product-card-${PRODUCT_ID}`)).toBeVisible();
    await expect(page.getByTestId(`pos-product-card-${coffeeId}`)).toHaveCount(0);
    const search = page.getByTestId('pos-mobile-catalog-header').getByRole('textbox');
    for (const term of ['Coffee', '202', 'COFFEE02']) {
      await search.fill(term);
      await expect(page.getByTestId(`pos-product-card-${coffeeId}`)).toBeVisible();
      await expect(page.getByTestId(`pos-product-card-${PRODUCT_ID}`)).toHaveCount(0);
    }
    await search.fill('');
    await expect(page.getByTestId(`pos-product-card-${PRODUCT_ID}`)).toBeVisible();
    await page.getByTestId('pos-station-back').click();
    await page.getByTestId(`pos-station-${bar}`).click();
    await expect(page.getByTestId(`pos-station-category-${drink}`)).toBeVisible();
    await expect(page.getByTestId(`pos-station-category-${food}`)).toHaveCount(0);
    await page.getByTestId(`pos-station-category-${drink}`).click();
    await expect(page.getByTestId(`pos-product-card-${coffeeId}`)).toBeVisible();
    await expect(page.getByTestId(`pos-product-card-${PRODUCT_ID}`)).toHaveCount(0);
    await page.getByTestId('pos-station-back').click();
    await page.getByTestId('pos-station-all').click();
    await expect(page.getByTestId(`pos-station-category-${other}`)).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(page.getByTestId('pos-mobile-station-navigation')).toHaveCount(0);
    await expect(flat.getByRole('button', { name: /Food/ })).toBeVisible();
    await expect(flat.getByRole('button', { name: /Drink/ })).toBeVisible();
  });
});
