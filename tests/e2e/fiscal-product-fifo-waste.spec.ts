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


test('actual Waste Center records and approves a dated ready product through the receipt route',async({page})=>{
 await page.addInitScript(()=>{localStorage.setItem('pos_lang','en');localStorage.setItem('pos_lang_preference_locked','1');});
 await mockInventoryBackend(page,true);
 const category='00000000-0000-0000-0000-000000000105',product='00000000-0000-0000-0000-000000000106',waste='00000000-0000-0000-0000-000000000107';
 let entry:Record<string,unknown>|null=null;
 const requests:{path:string;body:Record<string,unknown>}[]=[];
 await page.route(url=>url.origin===SUPABASE_ORIGIN&&url.pathname==='/rest/v1/waste_categories',route=>route.fulfill({json:[{id:category,name:'Damaged goods',is_active:true}]}));
 await page.route(url=>url.origin===SUPABASE_ORIGIN&&url.pathname==='/rest/v1/products',route=>route.fulfill({json:[{id:product,name:'Synthetic product',name_en:'Synthetic product',is_active:true,branch_id:BRANCH_ID,cost_price:10,sale_price:12}]}));
 await page.route(url=>url.origin===SUPABASE_ORIGIN&&url.pathname==='/rest/v1/waste_entries',route=>route.fulfill({json:entry?[entry]:[]}));
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_fiscal_product_waste_state`,route=>{
  const p=route.request().postDataJSON();return route.fulfill({json:{success:true,ready:true,mode:'fiscal',branch_id:BRANCH_ID,business_date:'2027-01-01',source_digest:p.p_action==='create'?null:'a'.repeat(32)}});
 });
 page.on('request',request=>{const path=new URL(request.url()).pathname;if(/\/rpc\/(process_fiscal_product_waste_action|create_waste_entry|approve_waste)$/.test(path))requests.push({path,body:request.postDataJSON()});});
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/process_fiscal_product_waste_action`,route=>{
  const p=route.request().postDataJSON();
  if(p.p_action==='create'){entry={id:waste,branch_id:BRANCH_ID,warehouse_id:WAREHOUSE_ID,product_id:product,waste_category_id:category,waste_type:'finished_good',quantity:3,unit_cost:10,total_cost:30,status:'pending',reason:'Synthetic waste',created_at:'2027-01-01T12:00:00Z',waste_category:{name:'Damaged goods'}};}
  else if(entry)entry={...entry,status:'approved',approved_total_cost:30.02};
  return route.fulfill({json:{success:true,waste_id:waste,status:entry?.status,business_date:'2027-01-01',replay:false,gl_posted:false}});
 });
 await login(page);await page.goto('/#/waste-center');
 await page.getByRole('button',{name:'Record Waste',exact:true}).click();
 const panel=page.getByTestId('modal-panel');
 await panel.getByLabel('Category',{exact:true}).selectOption(category);
 await panel.getByLabel('Warehouse (deducted on approval)',{exact:true}).selectOption(WAREHOUSE_ID);
 await panel.getByLabel('Product',{exact:true}).selectOption(product);
 await panel.getByLabel('Quantity',{exact:true}).fill('3');
 await panel.getByLabel('Reason',{exact:true}).fill('Synthetic waste');
 await panel.getByRole('button',{name:'Save',exact:true}).click();
 await expect(panel).not.toBeVisible();
 await page.getByRole('button',{name:'Approve',exact:true}).click();
 await expect(page.getByRole('button',{name:'Approve',exact:true})).toHaveCount(0);
 await expect(page.getByText('Approved',{exact:true}).filter({visible:true}).first()).toBeVisible();
 expect(requests).toEqual([
  {path:'/rest/v1/rpc/process_fiscal_product_waste_action',body:expect.objectContaining({p_action:'create',p_origin:'direct',p_branch_id:BRANCH_ID,p_business_date:'2027-01-01',p_payload:expect.objectContaining({warehouse_id:WAREHOUSE_ID,product_id:product,quantity:3})})},
  {path:'/rest/v1/rpc/process_fiscal_product_waste_action',body:expect.objectContaining({p_action:'approve',p_origin:'direct',p_waste_id:waste,p_business_date:'2027-01-01',p_expected_digest:'a'.repeat(32)})}
 ]);
});

test('actual Waste Center shows report scope failure instead of a zero and requests explicit selected dates',async({page})=>{
 await page.addInitScript(()=>{localStorage.setItem('pos_lang','en');localStorage.setItem('pos_lang_preference_locked','1');});
 await mockInventoryBackend(page,true);
 const requests:Record<string,unknown>[]=[];
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_waste_report`,route=>{
  const p=route.request().postDataJSON();requests.push(p);
  if(p.p_from_date==='2027-01-01'&&p.p_to_date==='2027-01-01')return route.fulfill({json:[{waste_category:'Proved category',waste_type:'finished_good',total_quantity:4,total_cost:40.02,entry_count:2}]});
  return route.fulfill({status:400,json:{code:'P0001',message:'FISCAL_WASTE_REPORT_DATE_RANGE_UNVERIFIED'}});
 });
 await login(page);await page.goto('/#/waste-center');
 await page.getByRole('button',{name:'Report',exact:true}).click();
 await expect(page.getByText('This period range is not verified. Select the exact first new business date only.')).toBeVisible();
 await page.getByLabel('From date',{exact:true}).fill('2027-01-01');
 await page.getByLabel('To date',{exact:true}).fill('2027-01-01');
 await page.getByRole('button',{name:'Show',exact:true}).click();
 await expect(page.getByText('Proved category',{exact:true})).toBeVisible();
 await expect(page.getByText('40.02',{exact:true})).toBeVisible();
 await expect(page.getByText('Recorded waste value is not an ending balance or a financial journal.')).toBeVisible();
 expect(requests[requests.length-1]).toMatchObject({p_branch_id:BRANCH_ID,p_from_date:'2027-01-01',p_to_date:'2027-01-01'});
});
