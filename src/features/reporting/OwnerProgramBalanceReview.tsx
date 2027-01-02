import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import {OwnerProgramStockReview} from './OwnerProgramStockReview';
import type {FiscalProgramBalanceBundle,FiscalProgramBalanceRow} from '@/api/domains/accounting';
const hash=/^[0-9a-f]{32}$/;
const fields=['recorded_event_count','unresolved_event_count','verified_journal_count','verified_inventory_movement_count','quantity_only_movement_count','unresolved_core_count','verified_cash_groups','unresolved_cash_groups','party_count','reconciled_party_count','no_recorded_party_count','unresolved_party_count','party_scope_blockers','stock_coordinate_count','stock_quantity_known_count','stock_value_known_count','stock_scope_issue_count'];
const statuses=new Set(['recorded_book_reconciled','no_recorded_obligation','unresolved','program_source_unresolved','program_scope_unresolved','no_recorded_stock_coordinate','recorded_stock_candidate','recorded_stock_quantity_only','external_document_required']);
const count=(n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
const amount=(n:unknown)=>n===null||typeof n==='number'&&Number.isFinite(n);
export function programBalanceLabel(s:string,ar:boolean){
 const labels:Record<string,[string,string]>={recorded_book_reconciled:['مطابق من السجلات','Matched recorded book'],no_recorded_obligation:['لا التزام مسجل (ليس صفرًا تاريخيًا)','No recorded obligation (not historical zero)'],recorded_stock_candidate:['مخزون مطابق من السجلات','Matched stock candidate'],recorded_stock_quantity_only:['الكمية مثبتة؛ القيمة تحتاج مصدرًا','Recorded quantity; value needs source'],no_recorded_stock_coordinate:['لا مخزون مسجل بهذا النطاق','No recorded stock coordinate'],external_document_required:['مستند خارجي مطلوب','External document required'],program_scope_unresolved:['نطاق غير مثبت','Scope unresolved'],program_source_unresolved:['مصدر غير مكتمل','Source incomplete'],unresolved:['فرق يحتاج مطابقة','Difference needs reconciliation']};
 const p=labels[s];return p?p[ar?0:1]:ar?'لم يفحص بعد':'Not checked';
}
export const programNeedsNoReentry=(s:string|undefined)=>['recorded_book_reconciled','no_recorded_obligation','recorded_stock_candidate','no_recorded_stock_coordinate'].includes(s??'');
export function OwnerProgramBalanceReview({branch,scopeReference,scopeDigest,visibleKeys,ar,disabled,onRows}:{branch:string;scopeReference:string;scopeDigest:string;visibleKeys:string[];ar:boolean;disabled:boolean;onRows:(rows:Record<string,FiscalProgramBalanceRow>)=>void}){
 const l=(a:string,b:string)=>ar?a:b;
 const [bundle,setBundle]=useState<FiscalProgramBalanceBundle|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const life=useRef(0),req=useRef<string|null>(null),ctrl=useRef<AbortController|null>(null);
 const keyString=visibleKeys.join(',');
 useEffect(()=>()=>{life.current++;ctrl.current?.abort();},[]);
 useEffect(()=>{
  onRows({});
  if(!bundle?.bundle_reference||!bundle.bundle_digest||!keyString)return;
  const keys=keyString.split(',');const c=new AbortController();let stale=false;
  void accounting.getFiscalOwnerProgramBalancePage({p_branch_id:branch,p_scope_id:scopeReference,p_scope_digest:scopeDigest,p_bundle_id:bundle.bundle_reference,p_bundle_digest:bundle.bundle_digest,p_keys:keys},c.signal).then(r=>{
   if(stale)return;const p=r.data;
   if(r.error||!p?.success||p.scope_reference!==scopeReference||p.bundle_reference!==bundle.bundle_reference||p.bundle_digest!==bundle.bundle_digest||p.recorded_candidate_only!==true||p.historically_certified!==false||p.operational_balance_changed!==false||p.ready!==false||!Array.isArray(p.rows)||p.rows.length!==keys.length||new Set(p.rows.map(x=>x.key)).size!==keys.length||!p.rows.every(x=>keys.includes(x.key)&&statuses.has(x.status)&&amount(x.recorded_old_book_candidate)&&amount(x.recorded_current_document_debt)&&[x.stock_coordinates,x.stock_quantity_known,x.stock_value_known].every(n=>n===null||count(n)))){
    setError(ar?'تعذر ربط نتيجة المطابقة بالصفوف الحالية.':'Could not match the program review to the current rows.');return;
   }
   onRows(Object.fromEntries(p.rows.map(x=>[x.key,x])));
  }).catch(()=>{if(!stale)setError(ar?'تعذر قراءة المطابقة الحالية.':'Could not read the current matching evidence.');});
  return()=>{stale=true;c.abort();};
 },[bundle,branch,scopeReference,scopeDigest,keyString,ar,onRows]);
 async function prepare(){
  if(disabled||busy)return;const n=++life.current;ctrl.current?.abort();const c=new AbortController();ctrl.current=c;setBusy(true);setError('');
  try{
   req.current??=crypto.randomUUID();const r=await accounting.prepareFiscalOwnerProgramBalances({p_branch_id:branch,p_scope_id:scopeReference,p_scope_digest:scopeDigest,p_request_id:req.current},c.signal);
   if(n!==life.current)return;const p=r.data;
   if(r.error||!p?.success||p.scope_reference!==scopeReference||p.scope_digest!==scopeDigest||typeof p.bundle_reference!=='string'||typeof p.bundle_digest!=='string'||!hash.test(p.bundle_digest)||!p.summary||!fields.every(k=>count(p.summary![k]))||p.program_recorded_sources_prepared!==true||p.historically_certified!==false||p.operational_balance_changed!==false||p.opening_applied!==false||p.receipt_created!==false||p.source_financial_complete!==false||p.ready!==false){
    req.current=null;setBundle(null);setError(l('تعذر تجهيز المصادر أو تغير النطاق. أعد المراجعة أولاً.','Recorded sources could not be prepared or the scope changed. Refresh the review first.'));return;
   }
   setBundle(p);
  }catch{if(n===life.current)setError(l('تعذر تجهيز المصادر المسجلة.','Could not prepare recorded sources.'));}
  finally{if(n===life.current)setBusy(false);}
 }
 const m=bundle?.summary;
 return <section className="space-y-2 rounded border p-3" data-testid="owner-program-balance-review">
  <h4 className="font-bold">{l('مراجعة الأرصدة المسجلة من النظام','Review recorded balances from the system')}</h4>
  <p>{l('البرنامج يجمع الإقفالات والخزينة والحسابات والمخزون من المصادر الأصلية. لا تعد إدخال ما طابقه النظام. المستندات الخارجية للنقد الفعلي والبنك والبطاقات غير المحصلة مطلوبة فقط لأنها خارج النظام.','The system gathers saved closes, treasury, accounts and stock from original sources. Do not re-enter matched records. Physical cash, bank statements and unsettled card documents are external evidence only.')}</p>
  <button type="button" className="rounded border px-3 py-2" disabled={busy||disabled} onClick={()=>void prepare()}>{busy?l('جارٍ مطابقة المصادر…','Matching sources…'):l('مطابقة الأرصدة المسجلة','Match recorded balances')}</button>
  {error&&<p role="alert">{error}</p>}
  {m&&<div className="space-y-1" data-testid="owner-program-balance-summary">
   <p>{l('العملاء والموردون المطابقون','Matched customers/suppliers')}: {m.reconciled_party_count} / {m.party_count} · {l('بلا التزام مسجل','No recorded obligation')}: {m.no_recorded_party_count} · {l('تحتاج مطابقة','Needs reconciliation')}: {m.unresolved_party_count}</p>
   <p>{l('المخزون','Stock')}: {l('الكميات المطابقة','Matched quantities')} {m.stock_quantity_known_count}/{m.stock_coordinate_count} · {l('القيم المطابقة','Matched values')} {m.stock_value_known_count}/{m.stock_coordinate_count}</p>
   {bundle?.bundle_reference&&bundle.bundle_digest&&<OwnerProgramStockReview key={bundle.bundle_reference} branch={branch} scopeReference={scopeReference} scopeDigest={scopeDigest} bundleReference={bundle.bundle_reference} bundleDigest={bundle.bundle_digest} ar={ar}/>}
   <p>{l('حركات الخزينة والدرج المطابقة','Matched treasury/drawer groups')}: {m.verified_cash_groups} · {l('غير مكتمل','Incomplete')}: {m.unresolved_cash_groups}</p>
   <p>{l('القيود المثبتة','Recorded journals')}: {m.verified_journal_count} · {l('حركات المخزون المثبتة','Recorded stock movements')}: {m.verified_inventory_movement_count} · {l('تحتاج مصدرًا أو تاريخًا','Need source or date evidence')}: {m.unresolved_core_count+m.unresolved_event_count}</p>
   <p>{l('هذه مراجعة مرصودة فقط؛ لم يُقفل الماضي أو يُعدّل أي رصيد.','This is a recorded-source review only; no historical lock or balance change.')}</p>
  </div>}
 </section>;
}
