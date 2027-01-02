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

test('receipt-era raw multi-count form admits exact two measured entries before save',async({page})=>{
 await page.addInitScript(()=>{localStorage.setItem('pos_lang','en');localStorage.setItem('pos_lang_preference_locked','1');});
 await mockInventoryBackend(page,true);
 const second='00000000-0000-0000-0000-000000000076',secondMaterial={...material,id:second,name:'Synthetic Sugar',code:'QA-RM-2'};
 await page.route(url=>url.origin===SUPABASE_ORIGIN&&url.pathname==='/rest/v1/raw_materials',route=>route.fulfill({json:[material,secondMaterial]}));
 const admission:unknown[]=[],writes:unknown[]=[],legacy:unknown[]=[];let ready=false;
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_fiscal_count_document_state`,route=>{
  admission.push(route.request().postDataJSON());
  return route.fulfill({json:ready?{success:true,mode:'fiscal',ready:true,business_date:'2027-01-01',branch_id:BRANCH_ID,warehouse_id:WAREHOUSE_ID}:{success:true,mode:'fiscal',ready:false,error:'FISCAL_COUNT_DOCUMENT_NOT_READY'}});
 });
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/process_fiscal_count_document_action`,route=>{
  writes.push(route.request().postDataJSON());return route.fulfill({json:{success:true,stock_count_id:'00000000-0000-0000-0000-000000000077',replay:false}});
 });
 page.on('request',r=>{if(new URL(r.url()).pathname.endsWith('/rpc/create_stock_count'))legacy.push(r.postDataJSON());});
 await login(page);await page.goto('/#/stock-counts');
 await page.getByRole('button',{name:'New Count',exact:true}).click();
 const panel=page.getByTestId('modal-panel');
 await panel.getByLabel('Warehouse',{exact:true}).selectOption(WAREHOUSE_ID);
 await panel.getByLabel('Count Type',{exact:true}).selectOption('cycle');
 await panel.getByLabel('Raw material',{exact:true}).selectOption(MATERIAL_ID);
 await panel.getByRole('spinbutton').first().fill('7');
 await panel.getByRole('button',{name:'Add Item',exact:true}).click();
 await panel.locator('select').nth(4).selectOption(second);
 await panel.getByRole('spinbutton').nth(1).fill('4');
 await panel.getByRole('button',{name:'Save Draft',exact:true}).click();
 await expect.poll(()=>admission.length).toBe(1);
 await expect(page.getByText('The current-period count path could not be confirmed. No change was approved.')).toBeVisible();
 expect(writes).toEqual([]);expect(legacy).toEqual([]);
 ready=true;await panel.getByRole('button',{name:'Save Draft',exact:true}).click();
 await expect.poll(()=>writes.length).toBe(1);
 expect(admission).toHaveLength(2);expect(legacy).toEqual([]);
 expect(writes[0]).toMatchObject({p_action:'create',p_business_date:'2027-01-01',p_branch_id:BRANCH_ID,p_warehouse_id:WAREHOUSE_ID,p_count_type:'cycle',p_items:[{raw_material_id:MATERIAL_ID,product_id:null,counted_quantity:7},{raw_material_id:second,product_id:null,counted_quantity:4}]});
 await expect(panel).not.toBeVisible();
});

test('direct raw warehouse adjustment uses exact approved scope and retry intent, never a count',async({page})=>{
 await page.addInitScript(()=>{localStorage.setItem('pos_lang','en');localStorage.setItem('pos_lang_preference_locked','1');});
 await mockInventoryBackend(page,true);
 const unit='00000000-0000-0000-0000-000000000078',price='a'.repeat(32),stock='b'.repeat(32);
 let ready=false;const states:unknown[]=[],writes:Array<Record<string,unknown>>=[],legacy:unknown[]=[];
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_fiscal_raw_direct_adjustment_state`,route=>{
  states.push(route.request().postDataJSON());
  return route.fulfill({json:ready?{success:true,mode:'fiscal',ready:true,business_date:'2027-01-01',branch_id:BRANCH_ID,warehouse_id:SECOND_WAREHOUSE,raw_material_id:MATERIAL_ID,unit_id:unit,unit_name:'kg',recorded_quantity:5,approved_unit_cost:9,price_source:'pricing',price_at:'2027-01-01T00:00:00Z',price_source_digest:price,stock_digest:stock,decrease_supported:true}:{success:true,mode:'fiscal',ready:false,error:'FISCAL_RAW_DIRECT_NOT_READY'}});
 });
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/process_fiscal_raw_direct_adjustment`,route=>{
  const payload=route.request().postDataJSON() as Record<string,unknown>;writes.push(payload);
  if(writes.length===1)return route.fulfill({status:500,json:{message:'QA lost response'}});
  return route.fulfill({json:{success:true,replay:true,operation_id:payload.p_operation_id,recorded_quantity:7,approved_unit_cost:9,quantity_delta:2,movement_value:18}});
 });
 page.on('request',r=>{if(/\/rpc\/(adjust_raw_stock|create_stock_count|process_fiscal_count_document_action)$/.test(new URL(r.url()).pathname))legacy.push(r.postDataJSON());});
 await login(page);await page.goto('/#/raw-materials/stock');
 await page.locator('button[title="Adjust Raw Material Stock"]:visible').click();
 await page.getByTestId('raw-adjustment-warehouse').selectOption(SECOND_WAREHOUSE);
 const draft=page.getByTestId('raw-direct-adjustment-draft');
 await draft.getByRole('button',{name:'Check direct adjustment'}).click();
 await expect(draft.getByText('No verified direct adjustment path for this warehouse and material. Stock was not changed.')).toBeVisible();
 expect(writes).toEqual([]);expect(legacy).toEqual([]);
 ready=true;await draft.getByRole('button',{name:'Check direct adjustment'}).click();
 await expect(draft.getByText(/Recorded warehouse quantity: 5 kg · Approved cost: 9/)).toBeVisible();
 await draft.getByLabel('Actual new quantity').fill('7');await draft.getByLabel('Adjustment reason').fill('QA actual physical correction');
 await draft.getByRole('button',{name:'Confirm direct adjustment'}).click();
 await expect.poll(()=>writes.length).toBe(1);
 await expect(draft.getByRole('button',{name:'Retry exact adjustment'})).toBeVisible();
 await draft.getByRole('button',{name:'Retry exact adjustment'}).click();
 await expect.poll(()=>writes.length).toBe(2);expect(writes[1]).toEqual(writes[0]);
 expect(states).toEqual([{p_branch_id:BRANCH_ID,p_warehouse_id:SECOND_WAREHOUSE,p_raw_material_id:MATERIAL_ID},{p_branch_id:BRANCH_ID,p_warehouse_id:SECOND_WAREHOUSE,p_raw_material_id:MATERIAL_ID}]);
 expect(writes[0]).toMatchObject({p_branch_id:BRANCH_ID,p_warehouse_id:SECOND_WAREHOUSE,p_raw_material_id:MATERIAL_ID,p_unit_id:unit,p_business_date:'2027-01-01',p_expected_quantity:5,p_new_quantity:7,p_price_source_digest:price,p_stock_digest:stock,p_reason:'QA actual physical correction'});
 await expect(draft.getByText('Direct adjustment was recorded once at the approved price.')).toBeVisible();expect(legacy).toEqual([]);
});
