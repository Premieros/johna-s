import {expect,test} from '@playwright/test';
import {ALL_PERMISSIONS} from '../../src/lib/permissionDefs';
import {mockSupabaseRealtime} from './mock-supabase-realtime';
const origin=process.env.VITE_SUPABASE_URL||'https://azzdesuowpdcoflmyezn.supabase.co';
const actor='00000000-0000-0000-0000-000000000091',branch='00000000-0000-0000-0000-000000000092',org='00000000-0000-0000-0000-000000000093';
const base64=(x:unknown)=>Buffer.from(JSON.stringify(x)).toString('base64url');
test('actual owner report starts a bounded saved-close review without any sealing or balance writes',async({page})=>{
 test.setTimeout(90000);
 const profile={id:actor,email:'owner@example.test',full_name:'QA Owner',role:'owner',is_active:true,branch_id:branch,username:'qa-owner',created_at:'2026-12-01T00:00:00Z'};
 const jwt=[base64({alg:'none',typ:'JWT'}),base64({aud:'authenticated',role:'authenticated',sub:actor,exp:Math.floor(Date.now()/1000)+3600}),'qa-only-signature'].join('.');
 const session={access_token:jwt,refresh_token:'qa-only-refresh',expires_in:3600,expires_at:Math.floor(Date.now()/1000)+3600,token_type:'bearer',user:{id:actor,aud:'authenticated',role:'authenticated',email:profile.email,user_metadata:{},app_metadata:{}}};
 const branchRow={id:branch,name:'QA owner branch',name_en:'QA owner branch',organization_id:org,is_active:true};
 const config={branch_id:branch,business_day_mode:'fixed_time',business_day_start:'08:00:00',business_day_end:'03:00:00',currency:'EGP'};
 const reads:unknown[]=[],writes:string[]=[],proposals:unknown[]=[];
 await page.addInitScript(()=>{localStorage.setItem('pos_lang','en');localStorage.setItem('pos_lang_preference_locked','1');});
 await page.setViewportSize({width:390,height:844});await mockSupabaseRealtime(page);
 await page.route(`${origin}/auth/v1/**`,route=>route.fulfill({json:route.request().url().includes('/user')?session.user:route.request().url().includes('/token')?session:{}}));
 await page.route(`${origin}/rest/v1/**`,route=>{
  const path=new URL(route.request().url()).pathname,method=route.request().method(),single=(route.request().headers()['accept']||'').includes('application/vnd.pgrst.object+json');
  const one=(v:unknown)=>route.fulfill({json:single?v:[v]});
  if(/\/rpc\/(?:.*confirm.*|day_close|close_shift|seed_opening_balances)$/.test(path))writes.push(path);
  if(path.endsWith('/users'))return one(profile);if(path.endsWith('/branches'))return one(branchRow);
  if(path.endsWith('/branch_settings'))return one(config);if(path.endsWith('/organizations'))return one({id:org,name:'QA Organization',is_active:true});
  if(path.endsWith('/organization_settings'))return one({organization_id:org,currency:'EGP'});
  if(path.endsWith('/roles'))return one({role:'owner',name_ar:'المالك',name_en:'Owner',permissions:ALL_PERMISSIONS,scope:'global',is_active:true});
  if(path.endsWith('/settings'))return one({id:'qa',currency:'EGP',language:'en',theme:'light'});
  if(path.endsWith('/rpc/get_my_disabled_organization_modules'))return route.fulfill({json:[]});
  if(path.endsWith('/rpc/get_login_email'))return route.fulfill({json:{success:true,email:profile.email}});
  if(path.endsWith('/rpc/can_review_fiscal_period'))return route.fulfill({json:route.request().postDataJSON().p_branch_id===branch});
  if(path.endsWith('/rpc/get_fiscal_owner_saved_period_review')){
   reads.push(route.request().postDataJSON());
   const rows=Array.from({length:31},(_,i)=>({branch_id:branch,business_date:'2025-01-'+String(31-i).padStart(2,'0'),source_status:i===0?'recorded_consistent':i===1?'saved_window_conflicting':'missing_saved_close',source_rows:i<2?1:0,recorded_cash:i===0?-12.35:i===1?25.12:null,recorded_card:i===0?45.67:null,recorded_currency:i===0?'EGP':null}));
   return route.fulfill({json:{success:true,period_start:'2025-01-01',through_date:'2025-01-31',source_class:'original_saved_daily_closes',review_only:true,period_sealed:false,opening_applied:false,historically_certified:false,owner_confirmation_available:false,branches:[{branch_id:branch,name:'QA owner branch'}],rows,summary:{expected_dates:31,recorded_consistent:1,missing_saved_close:29,not_elapsed_or_not_saved:0,unresolved_saved_dates:1,inactive_branch_count:0}}});
  }
  if(path.endsWith('/rpc/get_owner_period_opening_candidates'))return route.fulfill({json:{success:true,scope_digest:'a'.repeat(32),opening_date:'2025-02-01',uncovered_accounts:0,latest:null,
   rows:[{key:'b'.repeat(32),branch_id:branch,branch_name:'QA owner branch',account_label:'QA cash',account_type:'cash',account_scope:'branch',currency:'EGP',zero_eligible:false}],proposal_only:true,operational_balance_changed:false,period_sealed:false,historically_certified:false}});
  if(path.endsWith('/rpc/save_owner_period_opening_candidates')){proposals.push(route.request().postDataJSON());return route.fulfill({json:{success:true,reference:'qa-proposal',count:1,proposal_only:true,operational_balance_changed:false,period_sealed:false,historically_certified:false}});}
  if(path.includes('/rpc/'))return route.fulfill({json:{success:true}});
  if(method!=='GET'&&method!=='HEAD')writes.push(path);
  return route.fulfill({json:single?{}:[]});
 });
 await page.goto('/#/login');await page.locator('#login-username').fill('qa-owner');await page.locator('#login-pin').fill('1234');await page.locator('form button[type="submit"]').click();await expect(page).toHaveURL(/#\/dashboard$/);
 await page.evaluate(()=>{window.location.hash='/reports/month_review';});
 const review=page.getByTestId('owner-saved-period-review');
 await review.getByRole('button',{name:'Start period close review'}).click();expect(reads).toHaveLength(0);
 await review.getByLabel('Period type').selectOption('month');
 await review.getByLabel('Month',{exact:true}).fill('2025-01');
 await review.getByRole('button',{name:'Check saved closes for all branches'}).click();
 await expect(review.getByTestId('owner-saved-period-summary')).toContainText('Missing saved closes: 29');
 await expect(review.getByText('-12.35',{exact:true})).toBeVisible();await expect(review.getByText('45.67',{exact:true})).toBeVisible();
 await expect(review.getByText('Conflicting saved closing window',{exact:true})).toBeVisible();
 await expect(review.getByRole('button',{name:'Confirm final close (unavailable)'})).toBeDisabled();
 expect(reads).toEqual([{p_branch_id:branch,p_from_date:'2025-01-01',p_to_date:'2025-01-31'}]);
 const candidates=review.getByTestId('owner-opening-candidates');
 await candidates.getByRole('button',{name:'Load accounts for opening proposal'}).click();
 const pick=candidates.getByLabel('Owner choice QA cash');
 await expect(pick).toBeVisible();await expect(pick.locator('option[value="new_reporting_zero"]')).toHaveCount(0);
 await pick.selectOption('document_candidate');
 await candidates.getByLabel('Actual amount').fill('18.45');await candidates.getByLabel('Document date').fill('2025-01-31');await candidates.getByLabel('Count or statement reference').fill('Count 1');
 await candidates.getByRole('button',{name:'Save proposal only'}).click();
 await expect(candidates.getByRole('status')).toContainText('Proposal saved; no balance changed or period sealed.');
 expect(proposals).toEqual([expect.objectContaining({p_branch_id:branch,p_from_date:'2025-01-01',p_to_date:'2025-01-31',p_scope_digest:'a'.repeat(32),p_choices:{['b'.repeat(32)]:{mode:'document_candidate',amount:18.45,document_date:'2025-01-31',reference:'Count 1'}}})]);
 await expect(review.getByRole('button',{name:'Confirm final close (unavailable)'})).toBeDisabled();
 expect(writes).toEqual([]);
});
