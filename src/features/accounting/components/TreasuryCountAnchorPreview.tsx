import { useState } from 'react';
import { Button } from '@/components/Button';
import { DesignPanel } from '@/components/design';
import { formatFinancialCurrency } from '@/lib/format';

type EventReference={id:string;kind:'close'|'transfer';business_date:string;closed_at:string;daily_close_id:string|null;cash_after_outflows:number|null;cash_effect:number|null;reference_number:string|null;effect_verified:boolean;prior_period?:boolean;close_window_review_reason?:string|null};
export function countedMinor(value:string):number|null {
  if(!/^\d{1,12}(?:\.\d{1,2})?$/.test(value.trim()))return null;
  const [whole,fraction='']=value.trim().split('.');
  const n=Number(whole)*100+Number(fraction.padEnd(2,'0'));
  return Number.isSafeInteger(n)?n:null;
}
/** Read-only owner-facing proposal. The parent uses the verified existing
 * profile and permissions to narrow visibility, not to authorize a write.
 * No financial or closing RPC, persistence, auto-reset, or approval path. */
export function TreasuryCountAnchorPreview({accountName,recordedCash,reportedCash,events,loaded,branchName,currency,lang}:{
 accountName:string|null;recordedCash:number|null;reportedCash:number|null;events:EventReference[];
 loaded:boolean;branchName:string|null;currency:string;lang:'ar'|'en';
}){
 const ar=lang==='ar';const [open,setOpen]=useState(false);
 const [count,setCount]=useState('');const [countedAt,setCountedAt]=useState('');
 const [reason,setReason]=useState('');const [evidence,setEvidence]=useState('');
 const [workReviewed,setWorkReviewed]=useState(false);const [transfersReviewed,setTransfersReviewed]=useState(false);
 const amount=countedMinor(count);
 // RPC orders newest business-day event first. It is an evidence reference only,
 // not proof that all previous events or open work are already reconciled.
 const lastClose=loaded?events.find(row=>row.kind==='close'&&row.daily_close_id):undefined;
 const newerTransfers=lastClose?events.slice(0,events.indexOf(lastClose)).filter(row=>row.kind==='transfer'):[];
 const lastTransfer=newerTransfers[0];
 const money=(n:number|null|undefined)=>typeof n==='number'&&Number.isFinite(n)?formatFinancialCurrency(n,currency,lang):'—';
 const referenceDate=(row:EventReference)=>row.business_date;
 const oldDifference=amount!==null&&typeof reportedCash==='number'&&Number.isFinite(reportedCash)&&Number.isSafeInteger(amount-Math.round(reportedCash*100))?(amount-Math.round(reportedCash*100))/100:null;
 return <DesignPanel testId="treasury-count-anchor-preview" className="ui-accent-finance">
  <Button size="sm" variant="outline" onClick={()=>setOpen(v=>!v)}>{ar?'مطابقة الرصيد':'Reconcile balance'}</Button>
  {open&&<div className="mt-3 space-y-3">
    <p className="text-sm text-ui-muted">{ar?'راجع الرصيد المسجل ثم أدخل النقدي المعدود. التاريخ السابق محفوظ.':'Review recorded balance, then enter counted cash. Historical records are preserved.'}</p>
    <dl className="grid gap-2 sm:grid-cols-3 text-sm">
      <div><dt>{ar?'الفرع وحساب النقدي':'Branch and cash account'}</dt><dd>{branchName??'—'} · {accountName??'—'}</dd></div>
      <div><dt>{ar?'رصيد الحساب المسجل':'Recorded account balance'}</dt><dd>{money(recordedCash)}</dd></div>
      <div><dt>{ar?'تجميع الإقفالات القديم للمطابقة':'Historical calculation for reconciliation'}</dt><dd>{money(reportedCash)}</dd></div>
      <div><dt>{ar?'آخر قفلة محفوظة':'Latest saved close'}</dt><dd>{lastClose?referenceDate(lastClose)+' · '+money(lastClose.cash_after_outflows):'—'}</dd></div>
      <div><dt>{ar?'آخر تحويل ظاهر بعدها':'Latest retrieved transfer after it'}</dt><dd>{lastTransfer?referenceDate(lastTransfer)+' · '+(lastTransfer.reference_number??'—')+' · '+money(lastTransfer.cash_effect):'—'}</dd></div>
    </dl>
    {!loaded||!accountName||!lastClose||lastClose.close_window_review_reason||newerTransfers.some(t=>!t.effect_verified||t.prior_period) ? <p role="alert">{ar?'لا يتوفر حد إقفال وتحويلات صالح للمراجعة حاليًا.':'No suitable closing and transfer boundary is available for review.'}</p>:null}
    <div className="grid gap-2 sm:grid-cols-2">
      <label className="text-sm">{ar?'النقدي المعدود فعليًا':'Actual counted cash'} <input inputMode="decimal" value={count} onChange={e=>setCount(e.target.value)} aria-invalid={count!==''&&amount===null} className="block rounded border border-ui-border p-2" /></label>
      <label className="text-sm">{ar?'تاريخ ووقت الجرد (القاهرة)':'Count date and time (Cairo)'} <input type="datetime-local" value={countedAt} onChange={e=>setCountedAt(e.target.value)} className="block rounded border border-ui-border p-2"/></label>
      <label className="text-sm">{ar?'سبب التسوية':'Reconciliation reason'} <input value={reason} onChange={e=>setReason(e.target.value)} className="block rounded border border-ui-border p-2"/></label>
      <label className="text-sm">{ar?'مرجع محضر الجرد':'Count evidence reference'} <input value={evidence} onChange={e=>setEvidence(e.target.value)} className="block rounded border border-ui-border p-2"/></label>
    </div>
    <label className="block text-sm"><input type="checkbox" checked={transfersReviewed} onChange={e=>setTransfersReviewed(e.target.checked)}/> {ar?'راجعت التحويلات حتى وقت الجرد':'Reviewed transfers through count time'}</label>
    <label className="block text-sm"><input type="checkbox" checked={workReviewed} onChange={e=>setWorkReviewed(e.target.checked)}/> {ar?'لا توجد وردية أو حركة مفتوحة':'No open shift or movement'}</label>
    <p>{ar?'الرصيد المقترح':'Proposed opening'}: <b>{money(amount===null?null:amount/100)}</b> · {ar?'فرق المطابقة الحسابي مع التجميع القديم':'Arithmetic difference from historical calculation'}: <b>{money(oldDifference)}</b></p>
    <p role="status" className="text-sm text-ui-muted">{ar?'الاعتماد بعد تحقق النظام من الإقفال والتحويلات والصلاحية. هذه معاينة لا تُحفظ.':'Approval requires system-verified closing, transfers and owner authorization. Preview is not saved.'}</p>
    <Button type="button" disabled>{ar?'اعتماد الرصيد (غير متاح)':'Confirm opening (unavailable)'}</Button>
  </div>}
 </DesignPanel>;
}