import { beforeEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ rpc: vi.fn(), products: vi.fn(), raw: vi.fn(), final:vi.fn() }));
vi.mock('@/api', () => ({ supabase: { rpc: m.rpc }, costing: { getRawConsumptionCostBreakdown: m.raw }, accounting:{getBranchTreasuryFinalCloseReport:m.final} }));
vi.mock('@/features/trade/services/closingProducts', () => ({ loadClosingProducts: m.products }));
import { fetchDayClosingReportServer, buildA4DayClosingReportHtml } from '@/features/trade/services/dayClosingReport';
beforeEach(() => {
  vi.clearAllMocks();
  m.rpc.mockResolvedValue({ data: { success: true, branch_id: 'A', branch_name: 'Smouha', sales_details: [{ sale_id: 'included', status: 'completed' }, { sale_id: 'cancelled', status: 'cancelled' }], net_sales: 77, cash_after_outflows: 35 } });
  m.products.mockResolvedValue([{ productId: 'p', productName: '<Burger>', unitName: 'piece', quantity: 2, total: 40 }]);
});
describe('day closing sold products', () => {
  it('enriches only the server sale cohort, renders escaped products and preserves canonical cash/sales totals', async () => {
    const report = await fetchDayClosingReportServer('A', '2026-10-16');
    expect(m.products).toHaveBeenCalledExactlyOnceWith('A', ['included']);
    expect(report.netSales).toBe(77); expect(report.cashAfterOutflows).toBe(35);
    const html = buildA4DayClosingReportHtml(report, 'EGP', 'en');
    expect(html).toContain('Products sold'); expect(html).toContain('&lt;Burger&gt;');
    expect(html).toContain('2 piece'); expect(html).not.toContain('<Burger>');
  });
});

describe('original day closing payment methods',()=>{
  const section=(html:string)=>html.match(/<table data-section="payment-methods">[\s\S]*?<\/table>/)?.[0]??'';
  it('shows all saved payment methods prominently, without charging credit to cash or changing the original day and shifts',async()=>{
    m.final.mockResolvedValue({data:{success:true,branch_id:'A',branch_name:'QA branch',business_date:'2026-12-28',daily_close_status:'closed',snapshot:true,net_sales:7517,cash_sales:3543,cash_expenses:1820,cash_after_outflows:1723,
      payment_methods:[{method:'cash',invoice_count:31,sales_total:3543},{method:'card',invoice_count:15,sales_total:3639},{method:'credit',invoice_count:3,sales_total:335}],
      shifts:[{shift_id:'a',cashier_name:'QA AM',opened_at:'2026-12-28T08:00:00Z',closed_at:'2026-12-28T14:00:00Z'},{shift_id:'b',cashier_name:'QA PM',opened_at:'2026-12-28T14:00:00Z',closed_at:'2026-12-29T01:00:00Z'}]}});
    const report=await fetchDayClosingReportServer('A','2026-12-28','qa-close');
    expect(m.final).toHaveBeenCalledExactlyOnceWith({p_branch_id:'A',p_close_id:'qa-close'});
    expect(m.rpc).not.toHaveBeenCalled();
    expect(m.raw).not.toHaveBeenCalled();
    expect(report.netSales).toBe(7517);
    expect(report.cashSales).toBe(3543);
    expect(report.cashAfterOutflows).toBe(1723);
    expect(report.recordedPaymentMethods).toEqual([{method:'cash',invoiceCount:31,salesTotal:3543},{method:'card',invoiceCount:15,salesTotal:3639},{method:'credit',invoiceCount:3,salesTotal:335}]);
    const ar=buildA4DayClosingReportHtml(report,'EGP','ar'), en=buildA4DayClosingReportHtml(report,'EGP','en');
    expect(ar.indexOf('طرق الدفع المسجلة')).toBeLessThan(ar.indexOf('ملخص اليوم بالكامل'));
    expect(section(ar)).toContain('فيزا / بطاقة'); expect(section(ar)).toContain('آجل (غير محصل)'); expect(section(ar)).toContain('كاش');
    expect(section(en)).toMatch(/Cash<\/td><td class="num">31<\/td><td class="num strong">3,543.00 EGP/);
    expect(section(en)).toMatch(/Card<\/td><td class="num">15<\/td><td class="num strong">3,639.00 EGP/);
    expect(section(en)).toMatch(/Credit \(not collected\)<\/td><td class="num">3<\/td><td class="num strong">335.00 EGP/);
    expect(en).toContain('QA AM');expect(en).toContain('QA PM');expect(en).toContain('window.print()');
    expect(m.products).toHaveBeenCalledTimes(1);
  });
  it('preserves actual zero, negative and additional method; missing values are dashes, not guessed zero',async()=>{
    m.rpc.mockResolvedValue({data:{success:true,branch_id:'A',payment_methods:[{method:'wallet',invoice_count:0,sales_total:0},{method:'bank_transfer',invoice_count:2,sales_total:-12.35},{method:'<custom>',invoice_count:null,sales_total:null}]}});
    const report=await fetchDayClosingReportServer('A','2026-12-28');
    expect(report.recordedPaymentMethods).toEqual([{method:'wallet',invoiceCount:0,salesTotal:0},{method:'bank_transfer',invoiceCount:2,salesTotal:-12.35},{method:'<custom>',invoiceCount:null,salesTotal:null}]);
    const html=section(buildA4DayClosingReportHtml(report,'EGP','en'));
    expect(html).toMatch(/Wallet<\/td><td class="num">0<\/td><td class="num strong">0.00 EGP/);
    expect(html).toContain('Bank transfer');expect(html).toContain('-12.35 EGP');
    expect(html).toContain('&lt;custom&gt;</td><td class="num">—</td><td class="num strong">—');
    expect(html).not.toContain('<custom>');
  });
  it('distinguishes absent payment methods from an empty saved list without adding invented cash or card',async()=>{
    m.rpc.mockResolvedValueOnce({data:{success:true,branch_id:'A',net_sales:500,cash_sales:500}})
      .mockResolvedValueOnce({data:{success:true,branch_id:'A',payment_methods:[]}});
    const missing=await fetchDayClosingReportServer('A','2026-12-28');
    const empty=await fetchDayClosingReportServer('A','2026-12-28');
    expect(section(buildA4DayClosingReportHtml(missing,'EGP','en'))).toContain('Payment methods are not recorded in this report');
    const emptySection=section(buildA4DayClosingReportHtml(empty,'EGP','en'));
    expect(emptySection).toContain('No recorded payment methods');
    expect(emptySection).not.toContain('0.00 EGP');
  });
});

describe('frozen fiscal day closing details',()=>{
 const summary={success:true,branch_id:'A',branch_name:'QA branch',business_date:'2026-12-31',snapshot:true,daily_close_status:'closed',
  fiscal_period_side:'old',fiscal_source:'immutable_receipt_pin',window_start:'2026-12-31T08:00:00Z',window_end:'2027-01-01T01:00:00Z',
  gross_sales:50,discounts:0,taxes:0,returns:0,net_sales:50,expenses:3,cash_purchases:2,net_after_expenses:47,
  net_after_expenses_and_cash_purchases:45,cash_sales:50,cash_expenses:3,cash_after_outflows:45,invoice_count:1,shift_count:1,
  payment_methods:[{method:'cash',invoice_count:1,sales_total:50}],sales_details:[{sale_id:'original',status:'completed'}]};
 it('uses only frozen detail arrays and explicitly distinguishes unrecorded details from no rows',async()=>{
  m.final.mockResolvedValueOnce({data:summary});
  const missing=await fetchDayClosingReportServer('A','2026-12-31','frozen');
  expect(m.products).not.toHaveBeenCalled();expect(m.raw).not.toHaveBeenCalled();
  expect(missing.frozenDetailEvidence).toEqual({products:false,rawMaterials:false});
  const html=buildA4DayClosingReportHtml(missing,'EGP','en');
  expect(html).toContain('Product detail is not recorded in the original close');
  expect(html).toContain('Raw-material cost detail is not recorded in the original close');
  expect(html).not.toContain('No sold products in this day’s invoices');
  m.final.mockResolvedValueOnce({data:{...summary,products_sold:[],raw_materials:[]}});
  const zero=await fetchDayClosingReportServer('A','2026-12-31','frozen');
  expect(zero.frozenDetailEvidence).toEqual({products:true,rawMaterials:true});
  expect(buildA4DayClosingReportHtml(zero,'EGP','en')).toContain('No sold products in this day’s invoices');
  m.final.mockResolvedValueOnce({data:{...summary,products_sold:[{product_id:'p',product_name:'Stored burger',unit_name:'piece',quantity:1,total:50}],
    raw_materials:[{raw_material_id:'r',raw_material_name:'Stored flour',unit_name:'kg',consumed_quantity:2,actual_quantity:2,estimated_quantity:0,actual_cost:8,estimated_cost:0,displayed_cost:8}]}});
  const known=await fetchDayClosingReportServer('A','2026-12-31','frozen');
  expect(known.productsSold[0].productName).toBe('Stored burger');expect(known.rawMaterials[0].displayedCost).toBe(8);
  expect(buildA4DayClosingReportHtml(known,'EGP','en')).toContain('Cost recorded in the original close, without repricing');
  expect(m.products).not.toHaveBeenCalled();expect(m.raw).not.toHaveBeenCalled();
 });
 it('refuses partial frozen financial summaries instead of inventing zero',async()=>{
  m.final.mockResolvedValueOnce({data:{...summary,net_sales:null}});
  await expect(fetchDayClosingReportServer('A','2026-12-31','frozen')).rejects.toThrow('FISCAL_FROZEN_SUMMARY_INCOMPLETE');
  expect(m.products).not.toHaveBeenCalled();expect(m.raw).not.toHaveBeenCalled();
 });
});
