import {fireEvent,render,screen,waitFor} from '@testing-library/react';
import {beforeEach,describe,expect,it,vi} from 'vitest';
const state=vi.hoisted(()=>({role:'owner',allowed:true,eligibility:vi.fn(),review:vi.fn(),permissions:new Set<string>(),version:1}));
vi.mock('@/context/AuthContext',()=>({useAuth:()=>({user:{id:'qa',role:state.role,is_active:true}})}));
vi.mock('@/context/LanguageContext',()=>({useLanguage:()=>({lang:'en'})}));
vi.mock('@/lib/permissions',()=>({useCan:()=>(p:string)=>state.permissions.has(p)}));
vi.mock('@/hooks/useReportPermissionVersion',()=>({useReportPermissionVersion:()=>state.version}));
vi.mock('@/api',()=>({accounting:{canReviewFiscalPeriod:state.eligibility,getFiscalOwnerSavedPeriodReview:state.review}}));
import {OwnerSavedPeriodReview,savedPeriodBounds} from '@/features/reporting/OwnerSavedPeriodReview';
beforeEach(()=>{
 state.role='owner';state.permissions=new Set(['history.unlimited','reports.financial','accounts.view','accounting.reconciliation.manage']);state.version=1;
 state.eligibility.mockReset().mockResolvedValue({data:true,error:null});state.review.mockReset();
});
describe('owner saved period review',()=>{
 it('does not mount or read for nonowner and requires confirmed server eligibility',async()=>{
  state.role='super_admin';const v=render(<OwnerSavedPeriodReview branch="A"/>);expect(screen.queryByText('Start period close review')).toBeNull();expect(state.eligibility).not.toHaveBeenCalled();
  state.role='owner';state.eligibility.mockResolvedValue({data:false,error:null});v.rerender(<OwnerSavedPeriodReview branch="A"/>);
  await waitFor(()=>expect(state.eligibility).toHaveBeenCalled());expect(screen.queryByText('Start period close review')).toBeNull();expect(state.review).not.toHaveBeenCalled();
 });
 it('retires a delayed review on permission/source change and never offers final confirmation',async()=>{
  let resolve!:(v:unknown)=>void;state.review.mockImplementation(()=>new Promise(r=>{resolve=r;}));
  const v=render(<OwnerSavedPeriodReview branch="A"/>);
  fireEvent.click(await screen.findByRole('button',{name:'Start period close review'}));
  expect(screen.getByRole('button',{name:'Confirm final close (unavailable)'})).toBeDisabled();
  fireEvent.click(screen.getByRole('button',{name:'Check saved closes for all branches'}));
  await waitFor(()=>expect(state.review).toHaveBeenCalled());
  state.permissions.delete('history.unlimited');state.version++;
  v.rerender(<OwnerSavedPeriodReview branch="A"/>);resolve({data:{success:true},error:null});
  await waitFor(()=>expect(screen.queryByTestId('owner-saved-period-review')).toBeNull());
 });
 it('validates full calendar ranges including leap years',()=>{
  expect(savedPeriodBounds('month','2024-02','2027-01')).toEqual({from:'2024-02-01',to:'2024-02-29'});
  expect(savedPeriodBounds('year','2024','2027-01')).toEqual({from:'2024-01-01',to:'2024-12-31'});
  expect(savedPeriodBounds('year','2028','2027-01')).toBeNull();
 });
});
