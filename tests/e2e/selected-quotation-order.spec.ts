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

test('actual RFQ selected quotation explicitly creates exact draft, retries same intent and shows recorded order',async({page})=>{
 await page.addInitScript(()=>{localStorage.setItem('pos_lang','en');localStorage.setItem('pos_lang_preference_locked','1');});
 await mockInventoryBackend(page);
 const rfq='00000000-0000-0000-0000-000000000081',quote='00000000-0000-0000-0000-000000000082',supplier='00000000-0000-0000-0000-000000000083',source='a'.repeat(32);
 await page.route(url=>url.origin===SUPABASE_ORIGIN&&url.pathname==='/rest/v1/rfqs',route=>route.fulfill({json:[{id:rfq,rfq_number:'QA-RFQ',branch_id:BRANCH_ID,status:'awarded',created_at:new Date().toISOString()}],headers:{'content-range':'0-0/1'}}));
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_rfq_comparison`,route=>route.fulfill({json:[{item_id:MATERIAL_ID,item_type:'product',item_name:'Synthetic product',requested_quantity:2,best_supplier_name:'Synthetic supplier',best_unit_cost:10,avg_unit_cost:10,quotation_count:1,quotations:[{quotation_id:quote,supplier_id:supplier,supplier_name:'Synthetic supplier',unit_cost:10,status:'selected'}]}]}));
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_fiscal_procurement_rfq_state`,route=>route.fulfill({json:{success:true,mode:'legacy'}}));
 let ready=false;
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_procurement_selected_quote_order_state`,route=>route.fulfill({json:ready?{success:true,ready:true,quotation_number:'QA-QUOTE',supplier_id:supplier,total:20,source_digest:source,warehouses:[{id:WAREHOUSE_ID,name:'Warehouse A'}]}:{success:true,ready:false,error:'FISCAL_PROCUREMENT_QUOTE_ORDER_NOT_READY'}}));
 const writes:unknown[]=[],legacy:unknown[]=[];
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/process_procurement_selected_quote_order`,route=>{writes.push(route.request().postDataJSON());return writes.length===1?route.fulfill({status:500,json:{message:'response unavailable'}}):route.fulfill({json:{success:true,replay:true,purchase_id:'synthetic-po',invoice_number:'PO-QA-1'}});});
 page.on('request',request=>{if(/\/rpc\/(create_purchase_order|receive_purchase_order|update_purchase_order_status)$/.test(new URL(request.url()).pathname))legacy.push(request.postDataJSON());});
 await login(page);await page.goto('/#/purchases/rfqs');
 await expect(page.getByTestId('rfqs-page')).toBeVisible();
 await page.locator('button[title="Create Purchase Order"]:visible,button[title="Create purchase order"]:visible').click();
 await page.getByTestId('open-selected-quotation-order').click();
 const panel=page.getByTestId('selected-quotation-order-panel');
 await expect(panel).toContainText('Period-aware quotation ordering is not ready.');
 expect(writes).toHaveLength(0);ready=true;
 await panel.getByRole('button',{name:'Check again'}).click();
 await expect(panel.getByTestId('confirm-selected-quotation-order')).toBeDisabled();
 await panel.getByLabel('Receiving warehouse').selectOption(WAREHOUSE_ID);
 await panel.getByLabel('Payment method').selectOption('credit');
 await panel.getByTestId('confirm-selected-quotation-order').click();
 await expect.poll(()=>writes.length).toBe(1);
 await expect(panel.getByTestId('confirm-selected-quotation-order')).toBeEnabled();
 await panel.getByTestId('confirm-selected-quotation-order').click();
 await expect(panel).toContainText('PO-QA-1');
 expect(writes).toEqual([expect.objectContaining({p_quotation_id:quote,p_branch_id:BRANCH_ID,p_supplier_id:supplier,p_warehouse_id:WAREHOUSE_ID,p_payment_method:'credit',p_source_digest:source,p_notes:null}),writes[0]]);
 expect(legacy).toEqual([]);
});

test('actual RFQ sent comparison selects received quote then routes explicit draft into dated fiscal chain',async({page})=>{
 await page.addInitScript(()=>{localStorage.setItem('pos_lang','en');localStorage.setItem('pos_lang_preference_locked','1');});
 await mockInventoryBackend(page);
 const rfq='00000000-0000-0000-0000-000000000091',quote='00000000-0000-0000-0000-000000000092',supplier='00000000-0000-0000-0000-000000000093',quoteDigest='b'.repeat(32),graph='c'.repeat(32);
 let selected=false;
 await page.route(url=>url.origin===SUPABASE_ORIGIN&&url.pathname==='/rest/v1/rfqs',route=>route.fulfill({json:[{id:rfq,rfq_number:'QA-DATED-RFQ',branch_id:BRANCH_ID,status:selected?'awarded':'sent',created_at:new Date().toISOString()}],headers:{'content-range':'0-0/1'}}));
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_rfq_comparison`,route=>route.fulfill({json:[{item_id:MATERIAL_ID,item_type:'product',item_name:'Synthetic product',requested_quantity:2,best_supplier_name:'Supplier',best_unit_cost:10,avg_unit_cost:10,quotation_count:1,quotations:[{quotation_id:quote,supplier_id:supplier,supplier_name:'Supplier',unit_cost:10,status:selected?'selected':'received'}]}]}));
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_fiscal_procurement_rfq_state`,route=>route.fulfill({json:{success:true,mode:'fiscal',ready:true,business_date:'2027-01-01',source_digest:graph}}));
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_procurement_selected_quote_order_state`,route=>route.fulfill({json:{success:true,ready:true,quotation_number:'QA-DATED-Q',supplier_id:supplier,total:20,source_digest:quoteDigest,warehouses:[{id:WAREHOUSE_ID,name:'Warehouse A'}]}}));
 const writes:Record<string,unknown>[]=[],legacy:unknown[]=[];
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/process_fiscal_procurement_rfq_action`,route=>{
  const body=route.request().postDataJSON();writes.push(body);
  if(body.p_action==='select_quote'){selected=true;return route.fulfill({json:{success:true,quotation_id:quote,status:'selected'}});}
  return route.fulfill({json:{success:true,purchase_id:'synthetic-po',invoice_number:'PO-DATED-QA',replay:false}});
 });
 page.on('request',request=>{if(/\/rpc\/(select_supplier_quotation|create_purchase_order|process_procurement_selected_quote_order)$/.test(new URL(request.url()).pathname))legacy.push(request.postDataJSON());});
 await login(page);await page.goto('/#/purchases/rfqs');
 await page.locator('button[title="Comparison"]:visible').click();
 await page.locator('button[title="Select Quotation"]:visible,button[title="Select quotation"]:visible').click();
 await expect(page.getByTestId('open-selected-quotation-order')).toBeVisible();
 await page.getByTestId('open-selected-quotation-order').click();
 const panel=page.getByTestId('selected-quotation-order-panel');
 await panel.getByLabel('Receiving warehouse').selectOption(WAREHOUSE_ID);
 await panel.getByLabel('Payment method').selectOption('credit');
 await panel.getByTestId('confirm-selected-quotation-order').click();
 await expect(panel).toContainText('PO-DATED-QA');
 expect(writes).toEqual([
  expect.objectContaining({p_action:'select_quote',p_document_id:quote,p_branch_id:null,p_business_date:'2027-01-01',p_expected_digest:graph,p_payload:{},p_operation_id:expect.any(String)}),
  expect.objectContaining({p_action:'create_po',p_document_id:quote,p_branch_id:BRANCH_ID,p_business_date:'2027-01-01',p_expected_digest:graph,p_payload:{supplier_id:supplier,warehouse_id:WAREHOUSE_ID,payment_method:'credit',notes:null,source_digest:quoteDigest},p_operation_id:expect.any(String)})
 ]);
 expect(legacy).toEqual([]);
});

test('actual Receiving page uses exact dated partial GRN and repeats the same operation after lost response',async({page})=>{
 await page.addInitScript(()=>{localStorage.setItem('pos_lang','en');localStorage.setItem('pos_lang_preference_locked','1');});
 await mockInventoryBackend(page);
 const po='00000000-0000-0000-0000-000000000094',item='00000000-0000-0000-0000-000000000095',source='d'.repeat(32);
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_purchase_backorders`,route=>route.fulfill({json:[{purchase_id:po,purchase_item_id:item,invoice_number:'QA-PO',supplier_name:'Supplier',branch_id:BRANCH_ID,item_name:'Synthetic Product',unit_name:'piece',ordered_quantity:2,received_quantity:0,remaining:2,unit_cost:10}]}));
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/get_fiscal_procurement_rfq_state`,route=>route.fulfill({json:{success:true,mode:'fiscal',ready:true,business_date:'2027-01-01',source_digest:source}}));
 const writes:Record<string,unknown>[]=[],legacy:unknown[]=[];
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/process_fiscal_procurement_rfq_action`,route=>{
  writes.push(route.request().postDataJSON());return writes.length===1?route.fulfill({status:500,json:{message:'response unavailable'}}):route.fulfill({json:{success:true,fully_received:false,receipt_id:'QA-GRN',replay:true}});
 });
 page.on('request',request=>{if(/\/rpc\/receive_purchase_order$/.test(new URL(request.url()).pathname))legacy.push(request.postDataJSON());});
 await login(page);await page.goto('/#/purchases/receiving');
 await page.getByRole('button',{name:'Receive',exact:true}).click();
 const panel=page.getByTestId('modal-panel');
 await panel.getByRole('spinbutton').fill('1');
 await panel.getByRole('button',{name:/save|receive/i}).last().click();
 await expect.poll(()=>writes.length).toBe(1);
 await panel.getByRole('button',{name:/save|receive/i}).last().click();
 await expect(panel).not.toBeVisible();
 expect(writes).toHaveLength(2);expect(writes[0]).toEqual(writes[1]);
 expect(writes[0]).toMatchObject({p_action:'receive_po',p_document_id:po,p_business_date:'2027-01-01',p_expected_digest:source,p_payload:{items:[{purchase_item_id:item,quantity_received:1}]},p_operation_id:expect.any(String)});
 expect(legacy).toEqual([]);
});
