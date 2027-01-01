import { useEffect, useRef, useState } from 'react';
import * as api from '@/api';
import { Button } from '@/components/Button';
import { Select } from '@/components/Input';
import { formatCurrency } from '@/lib/format';

type QuoteState = { success?:boolean; ready?:boolean; error?:string; already_created?:boolean; invoice_number?:string; quotation_number?:string; supplier_id?:string; total?:number; warehouses?:{id:string;name:string}[]; source_digest?:string };

export function SelectedQuotationOrderPanel({ quotationId, branchId, lang, currency, onCreated }: {quotationId:string;branchId:string;lang:'ar'|'en';currency:string;onCreated:()=>void}) {
 const ar=lang==='ar';
 const active=useRef(true);
 const [state,setState]=useState<QuoteState|null>(null);
 const [loading,setLoading]=useState(true);
 const [reload,setReload]=useState(0);
 const [warehouse,setWarehouse]=useState('');
 const [method,setMethod]=useState<''|'cash'|'credit'>('');
 const [saving,setSaving]=useState(false);
 const busy=useRef(false);
 const [error,setError]=useState('');
 const [invoice,setInvoice]=useState('');
 const label=(code:string)=>({
  PROCUREMENT_QUOTE_SELECTION_UNVERIFIED:ar?'العرض المختار قديم أو لم يثبت مصدر الاختيار. لا يمكن إنشاء أمر مكرر.':'The selected quotation has no verified selection source. A duplicate order will not be created.',
  PROCUREMENT_QUOTE_ORDER_ALREADY_CREATED:ar?'تم إنشاء أمر شراء لهذا العرض بالفعل.':'An order already exists for this quotation.',
  PROCUREMENT_QUOTE_ORDER_SOURCE_CHANGED:ar?'تغيرت بيانات العرض أو طلب الشراء. أعد التحقق.':'The quotation or request changed. Check again.',
  FISCAL_PROCUREMENT_QUOTE_ORDER_NOT_READY:ar?'إنشاء أمر لهذه الفترة غير متاح حتى اكتمال ضوابط الفترة.':'Period-aware quotation ordering is not ready.',
  FISCAL_PROCUREMENT_RFQ_SOURCE_CHANGED:ar?'تغير مصدر أمر الشراء. أعد التحقق من البيانات قبل التنفيذ.':'The procurement source changed. Recheck before submitting.',
  FISCAL_PROCUREMENT_RFQ_DATE_UNVERIFIED:ar?'تاريخ يوم العمل غير متحقق. لا يمكن ترحيل حركة غير مؤرخة.':'The business date is not verified. An undated action cannot be posted.',
  WAREHOUSE_REQUIRED:ar?'لا يوجد مخزن نشط للفرع.':'There is no active warehouse for this branch.',
  WAREHOUSE_BRANCH_MISMATCH:ar?'المخزن غير تابع للفرع.':'The warehouse does not belong to the branch.',
  PROCUREMENT_QUOTE_ITEMS_UNSUPPORTED:ar?'راجع كميات وأسعار وأصناف العرض أولًا.':'Check the quotation quantities, prices and items first.',
 } as Record<string,string>)[code]||(ar?'تعذر متابعة إنشاء الأمر. أعد التحقق من العرض.':'The purchase order could not be prepared. Check the quotation again.');
 useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
 useEffect(()=>{
  let current=true;
  setLoading(true);setError('');setWarehouse('');setMethod('');
  void api.procurement.getSelectedQuotationOrderState({p_quotation_id:quotationId,p_branch_id:branchId}).then(({data,error:err})=>{
   if(!current)return;
   setState(data||null);
   if(err||!data?.success)setError(err?.message||data?.error||'PROCUREMENT_QUOTE_ORDER_FAILED');
   if(data?.already_created)setInvoice(data.invoice_number||'');
  }).catch(()=>{if(current)setError('PROCUREMENT_QUOTE_ORDER_FAILED');}).finally(()=>{if(current)setLoading(false);});
  return()=>{current=false;};
 },[quotationId,branchId,reload]);
 const create=async()=>{
  if(busy.current||!state?.ready||!state.supplier_id||!state.source_digest||!warehouse||!method)return;
  busy.current=true;setSaving(true);setError('');
  try{
   const {data,error:err}=await api.procurement.processSelectedQuotationOrder({p_quotation_id:quotationId,p_branch_id:branchId,p_supplier_id:state.supplier_id,p_warehouse_id:warehouse,p_payment_method:method,p_notes:null,p_source_digest:state.source_digest});
   if(!active.current)return;
   if(err||!data?.success){setError(err?.message||data?.error||'PROCUREMENT_QUOTE_ORDER_FAILED');return;}
   setInvoice(data.invoice_number||'');setState({...state,ready:false,already_created:true,invoice_number:data.invoice_number});onCreated();
  }catch{if(active.current)setError('PROCUREMENT_QUOTE_ORDER_FAILED');}
  finally{busy.current=false;if(active.current)setSaving(false);}
 };
 return <section data-testid="selected-quotation-order-panel" className="space-y-3 border border-ui-border rounded-md p-4">
  <h3 className="font-semibold text-ui-text">{ar?'إنشاء أمر شراء من العرض المختار':'Create purchase order from selected quotation'}</h3>
  {loading?<p role="status" className="text-ui-muted">{ar?'جاري التحقق من العرض…':'Checking quotation…'}</p>:null}
  {error?<p role="alert" className="text-ui-danger">{label(error)}</p>:null}
  {state?.already_created?<p role="status" className="text-ui-success">{ar?'أمر الشراء المسجل:':'Recorded purchase order:'} {invoice||state.invoice_number||'—'}</p>:null}
  {!loading&&state?.success&&!state.ready&&!state.already_created&&state.error?<p role="status" className="text-ui-muted">{label(state.error)}</p>:null}
  {!loading&&state?.ready&&!state.already_created?<div className="space-y-3">
   <p className="text-sm text-ui-text">{state.quotation_number} · {formatCurrency(Number(state.total||0),currency,lang)}</p>
   <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
    <Select label={ar?'مخزن الاستلام':'Receiving warehouse'} value={warehouse} onChange={e=>setWarehouse(e.target.value)} disabled={saving} required>
     <option value="">—</option>{(state.warehouses||[]).map(w=><option key={w.id} value={w.id}>{w.name}</option>)}
    </Select>
    <Select label={ar?'طريقة الدفع':'Payment method'} value={method} onChange={e=>setMethod(e.target.value as ''|'cash'|'credit')} disabled={saving} required>
     <option value="">—</option><option value="cash">{ar?'نقدي':'Cash'}</option><option value="credit">{ar?'آجل':'Credit'}</option>
    </Select>
   </div>
   <p className="text-xs text-ui-muted">{ar?'ينشأ أمر مسودة فقط؛ الاستلام والدفع مراحل منفصلة.':'Only a draft order is created. Receiving and payment are separate stages.'}</p>
   <Button data-testid="confirm-selected-quotation-order" disabled={saving||!warehouse||!method} onClick={()=>void create()}>{saving?(ar?'جاري الإنشاء…':'Creating…'):(ar?'تأكيد إنشاء أمر الشراء':'Confirm purchase order')}</Button>
  </div>:null}
  {!loading&&!state?.already_created&&(!state?.ready||error)&&<Button variant="secondary" size="sm" disabled={saving} onClick={()=>setReload(n=>n+1)}>{ar?'إعادة التحقق':'Check again'}</Button>}
 </section>;
}
