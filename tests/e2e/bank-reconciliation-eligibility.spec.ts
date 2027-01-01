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

test('actual bank reconciliation has no cash fallback and sends only the selected branch bank',async({page})=>{
 await page.addInitScript(()=>{localStorage.setItem('pos_lang','en');localStorage.setItem('pos_lang_preference_locked','1');});
 await mockInventoryBackend(page);
 const cash='00000000-0000-0000-0000-000000000101',bank='00000000-0000-0000-0000-000000000102',foreign='00000000-0000-0000-0000-000000000103';
 let hasBank=false;
 const writes:unknown[]=[];
 await page.route(url=>url.origin===SUPABASE_ORIGIN&&url.pathname==='/rest/v1/treasury_accounts',route=>route.fulfill({json:[
  {id:cash,branch_id:BRANCH_ID,account_name:'Cash drawer',account_type:'cash',kind:'branch_cash',scope:'branch',is_active:true},
  {id:foreign,branch_id:'00000000-0000-0000-0000-000000000104',account_name:'Foreign bank',account_type:'bank',kind:'bank',scope:'branch',is_active:true},
  ...(hasBank?[{id:bank,branch_id:BRANCH_ID,account_name:'Branch bank',account_type:'bank',kind:'bank',scope:'branch',is_active:true}]:[])
 ]}));
 await page.route(`${SUPABASE_ORIGIN}/rest/v1/rpc/create_bank_reconciliation`,route=>{writes.push(route.request().postDataJSON());return route.fulfill({json:{success:true,reconciliation_id:'synthetic-recon',statement_balance:0,book_balance:0,difference:0}});});
 await login(page);await page.goto('/#/reconciliation');
 const branch=page.getByTestId('reconciliation-branch-panel').locator('select');
 await branch.selectOption(BRANCH_ID);
 await expect(page.getByTestId('bank-reconciliation-account-status')).toContainText('No active bank account for this branch.');
 await expect(page.getByTestId('create-bank-reconciliation')).toBeDisabled();expect(writes).toHaveLength(0);
 hasBank=true;await branch.selectOption('');await branch.selectOption(BRANCH_ID);
 await expect(page.getByTestId('create-bank-reconciliation')).toBeEnabled();
 await page.getByTestId('create-bank-reconciliation').click();
 const panel=page.getByTestId('modal-panel');
 const account=panel.getByRole('combobox');
 await expect(account.locator('option')).toHaveCount(2);
 await expect(account.locator('option').nth(1)).toHaveAttribute('value',bank);
 await account.selectOption(bank);
 await panel.getByRole('spinbutton').fill('0');
 await panel.getByRole('button',{name:/reconciliation/i}).last().click();
 await expect(panel).not.toBeVisible();
 expect(writes).toEqual([expect.objectContaining({p_branch_id:BRANCH_ID,p_treasury_account_id:bank,p_statement_balance:0})]);
});
