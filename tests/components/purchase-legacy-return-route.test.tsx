/** Actual existing PurchasesPage route remains legacy while private stage is inactive. */
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,describe,expect,it,vi} from 'vitest';
const {fetchPurchaseMeta,show,reloadPurchases,legacyReturn}=vi.hoisted(()=>({
 fetchPurchaseMeta:vi.fn(),show:vi.fn(),reloadPurchases:vi.fn(),legacyReturn:vi.fn(),
}));
vi.mock('@/api',()=>({trade:{processPurchaseReturn:legacyReturn,nextDocumentNumber:async()=>({data:{success:true,number:'QA'},error:null})}}));
vi.mock('@/features/trade/services/purchasePageData',()=>({fetchPurchaseMeta}));
vi.mock('@/features/costing/services/rawCurrentPriceData',()=>({
 loadRawMaterialDisplayPrices:async()=>[],rawCurrentPriceMap:()=>({}),
}));
vi.mock('@/context/LanguageContext',()=>({useLanguage:()=>({lang:'ar',t:(s:string)=>s})}));
vi.mock('@/context/AuthContext',()=>({useAuth:()=>({user:{id:'qa-operator',branch_id:'qa-branch'}})}));
vi.mock('@/lib/useBranchFilter',()=>({useBranchFilter:()=>null}));
vi.mock('@/lib/useHistoryAccess',()=>({useHistoryAccess:()=>({unlimited:true,minIso:null})}));
vi.mock('@/components/Toast',()=>({useToast:()=>({show})}));
vi.mock('@/lib/audit',()=>({logAudit:async()=>{}}));
vi.mock('@/lib/permissions',()=>({useCan:()=> (permission:string)=>permission==='purchases.manage'}));
vi.mock('@/context/SettingsContext',()=>({useSettings:()=>({effectiveSettings:()=>({currency:'EGP'})})}));
vi.mock('@/hooks/useBranches',()=>({useBranches:()=>({branches:[{id:'qa-branch',name:'QA Branch'}]})}));
vi.mock('@/hooks/usePaginatedRows',()=>({usePaginatedRows:()=>({
 rows:[{id:'qa-purchase',branch_id:'qa-branch',invoice_number:'QA-100',supplier_id:'qa-vendor',
 supplier:{id:'qa-vendor',name:'QA Vendor'},status:'completed',created_at:'2026-12-31T12:00:00Z',
 subtotal:100,total:100,discount_amount:0,tax_amount:0,paid_amount:0,returned_amount:0,payment_method:'credit'}],
 loading:false,error:null,total:1,hasMore:false,refresh:reloadPurchases,fetchAll:async()=>[],
})}));
vi.mock('@/core/guard',()=>({useOperationalGuard:()=>({guardPurchase:()=>true}),PrerequisiteAlertBanner:()=>null,PREREQUISITE_STEPS:{}}));
import {PurchasesPage} from '@/features/trade/pages/PurchasesPage';
describe('existing purchase reverse route remains unchanged',()=>{
 afterEach(()=>{cleanup();vi.restoreAllMocks();vi.clearAllMocks();});
 it('actual visible reverse action cancels without request and confirms only existing legacy payload, never an invented private operation ID',async()=>{
  fetchPurchaseMeta.mockResolvedValue({suppliers:[],products:[],rawMaterials:[],warehouses:[],rawUnits:[]});
  legacyReturn.mockResolvedValue({data:{success:true,returned_amount:100,fully_returned:true},error:null});
  const confirm=vi.spyOn(window,'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  const prompt=vi.spyOn(window,'prompt').mockReturnValueOnce(null).mockReturnValue('QA explicit reversal');
  render(<MemoryRouter><PurchasesPage/></MemoryRouter>);
  await screen.findByTestId('purchases-page');
  // The responsive desktop/mobile renderers both expose the same action in JSDOM.
  const reverse=await screen.findAllByTitle('إلغاء/عكس فاتورة الشراء');
  expect(reverse).toHaveLength(2);
  fireEvent.click(reverse[0]);expect(confirm).toHaveBeenCalledTimes(1);expect(prompt).not.toHaveBeenCalled();expect(legacyReturn).not.toHaveBeenCalled();
  fireEvent.click(reverse[1]);expect(prompt).toHaveBeenCalledTimes(1);expect(legacyReturn).not.toHaveBeenCalled();
  fireEvent.click(reverse[0]);
  await waitFor(()=>expect(legacyReturn).toHaveBeenCalledTimes(1));
  expect(legacyReturn.mock.calls[0][0]).toEqual({p_purchase_id:'qa-purchase',p_items:null,p_reason:'QA explicit reversal'});
  await waitFor(()=>expect(reloadPurchases).toHaveBeenCalled());
 });
});
