import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import type {FiscalOfflineBarrierStatus} from '@/api/domains/accounting';
const count=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
export function OwnerOfflineDrainBarrier({branch,scopeReference,scopeDigest,ar,disabled}:{branch:string;scopeReference:string;scopeDigest:string;ar:boolean;disabled:boolean}){
 const l=(a:string,b:string)=>ar?a:b;
 const [result,setResult]=useState<FiscalOfflineBarrierStatus|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const ctrl=useRef<AbortController|null>(null),generation=useRef(0),request=useRef<string|null>(null);
 useEffect(()=>()=>{generation.current++;ctrl.current?.abort();},[]);
 async function run(refresh:boolean){
  if(busy||disabled)return;const id=++generation.current;ctrl.current?.abort();const c=new AbortController();ctrl.current=c;setBusy(true);setError('');
  const args={p_branch_id:branch,p_scope_id:scopeReference,p_scope_digest:scopeDigest};
  try{
   const r=refresh&&result?.barrier_reference?await accounting.getFiscalOwnerOfflineBarrierStatus({...args,p_barrier_reference:result.barrier_reference},c.signal):await accounting.prepareFiscalOwnerOfflineBarrier({...args,p_request_id:request.current??(request.current=crypto.randomUUID())},c.signal);
   if(id!==generation.current)return;const p=r.data;
   if(r.error||!p?.success||!p.barrier_reference||p.ready!==false||p.legacy_unknown_clients!==true||p.offline_lease_enforced!==false||!count(p.registered_device_count)||!p.registry_digest||!/^[0-9a-f]{32}$/.test(p.registry_digest)){
    if(p?.error==='FISCAL_OFFLINE_ROSTER_CHANGED')request.current=null;
    setError(l('تعذر تحديث فحص الأجهزة. أعد المحاولة أو جهز قائمة جديدة.','Device review could not be refreshed. Retry or prepare a new roster.'));return;
   }
   if(refresh&&(!count(p.current_registered_device_count)||!count(p.acknowledged_device_count)||!count(p.local_clear_candidate_count)||!count(p.pending_device_count)||!count(p.observed_unresolved_count)||!count(p.unverified_receipt_count)||p.acknowledged_device_count+p.pending_device_count!==p.registered_device_count||p.local_clear_candidate_count>p.acknowledged_device_count||typeof p.roster_changed!=='boolean'||p.whole_branch_verified!==false||p.local_queues_frozen!==false||p.receipt_payload_verified!==false)){setError(l('لم تتأكد نتيجة فحص الأجهزة.','Device review response could not be verified.'));return;}
   setResult(p);if(!refresh)request.current=null;
  }catch{if(id===generation.current)setError(l('لم يتأكد فحص الأجهزة.','Device review not confirmed.'));}
  finally{if(id===generation.current)setBusy(false);}
 }
 return <section className="space-y-2 rounded border border-ui-border p-2" data-testid="owner-offline-drain-barrier">
  <h4 className="font-bold">{l('فحص أجهزة البيع قبل الإغلاق','POS device review before close')}</h4>
  <p>{l('يسجل الموظف الجهاز ويفحص طوابير البيع من نقطة البيع. الأجهزة القديمة أو غير المتصلة لا تزال غير مؤكدة؛ هذا الفحص لا يغلق الفترة.','Staff register each device and inspect its queues from POS. Unknown or disconnected legacy devices remain unverified; this review does not close the period.')}</p>
  <button type="button" disabled={busy||disabled} onClick={()=>void run(false)} className="rounded border px-3 py-2">{l('تجهيز قائمة الأجهزة','Prepare device roster')}</button>{result&&<button type="button" disabled={busy||disabled} onClick={()=>void run(true)} className="ms-2 rounded border px-3 py-2">{l('تحديث نتيجة الأجهزة','Refresh device review')}</button>}
  {error&&<p role="alert">{error}</p>}
  {result&&<div aria-live="polite"><p>{l('الأجهزة المسجلة','Registered devices')}: {result.registered_device_count}</p>
   {result.acknowledged_device_count!==undefined&&<p>{l('أرسلت الفحص','Reported review')}: {result.acknowledged_device_count} · {l('لم ترسل','Awaiting review')}: {result.pending_device_count} · {l('حركات معلقة','Pending movements')}: {result.observed_unresolved_count} · {l('مفاتيح إيصالات لم تطابق','Unmatched receipt keys')}: {result.unverified_receipt_count}</p>}
   {result.roster_changed&&<p>{l('تغيرت قائمة الأجهزة. جهز قائمة جديدة.','Device roster changed. Prepare a new roster.')}</p>}
   <p>{l('لا يمكن اعتماد الإغلاق من هذا الفحص وحده.','The period cannot be sealed from this review alone.')}</p></div>}
 </section>;
}
