import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';

type Result=NonNullable<Awaited<ReturnType<typeof accounting.getFiscalPeriodTreasuryReport>>['data']>;
type Row=NonNullable<Result['rows']>[number];
type Props={branch:string;through:string;nextStart:string;ar:boolean;owner:boolean;onOpenRecord:(row:Row)=>void};
export function FiscalTreasuryPeriodReview({branch,through,nextStart,ar,owner,onOpenRecord}:Props){
 const [from,setFrom]=useState(through),[to,setTo]=useState(through),[result,setResult]=useState<Result|null>(null);
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 const generation=useRef(0),control=useRef<AbortController|null>(null);
 const label=(a:string,b:string)=>ar?a:b;
 function retire(){generation.current++;control.current?.abort();setResult(null);setBusy(false);setError('');}
 useEffect(()=>()=>{generation.current++;control.current?.abort();},[]);
 function select(a:string,b:string){retire();setFrom(a);setTo(b);}
 const money=(v:number|null|undefined)=>typeof v==='number'&&Number.isFinite(v)?new Intl.NumberFormat(ar?'ar-EG-u-nu-latn':'en',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v):label('غير متاح','Unavailable');
 async function read(){
  if(!owner||busy)return;
  const days=(Date.parse(to+'T00:00:00Z')-Date.parse(from+'T00:00:00Z'))/86400000;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to)||!Number.isFinite(days)||days<0||days>30||from<=through&&to>through||from>through&&from!==nextStart){
   setError(label('اختر فترة واحدة حتى 31 يومًا؛ الفترة الجديدة تبدأ من تاريخ الافتتاح.','Choose one period up to 31 days; new period must start at its opening.'));setResult(null);return;
  }
  const token=++generation.current;const abort=new AbortController();control.current?.abort();control.current=abort;setBusy(true);setError('');setResult(null);
  try{
   const response=await accounting.getFiscalPeriodTreasuryReport({p_branch_id:branch,p_from:from,p_to:to},abort.signal);
   if(token!==generation.current)return;
   const data=response.data;
   if(response.error||data?.success!==true||data.branch_id!==branch||data.period_start!==from||data.period_end!==to||data.through_date!==through||data.next_start!==nextStart||data.period_side!==(to<=through?'old':'new')||data.physical_balance_verified!==false||data.historically_certified!==false||!Array.isArray(data.rows)){
    setError(label('لا يوجد مصدر موثق كافٍ للفترة المحددة. لم تُجمع الفترتان ولم يُفترض رصيد.','The selected period has insufficient verified sources. No periods combined and no balance inferred.'));return;
   }
   setResult(data);
  }catch{if(token===generation.current)setError(label('تعذر قراءة الفترة.','Could not read the period.'));}
  finally{if(token===generation.current)setBusy(false);}
 }
 return <section data-testid="fiscal-treasury-period-review" className="space-y-3">
  <p role="status">{label('تم فصل الفترة السابقة؛ اختر كشفًا للفترة السابقة أو الجديدة. لا يوجد رصيد فعلي مؤكد من هذا التقرير.','Previous period separated; choose an old or new period statement. This report does not verify physical holdings.')}</p>
  {!owner?<p role="alert">{label('كشف الفترة حاليًا يتطلب صلاحية المالك.','Period statement currently requires owner permission.')}</p>:<>
   <div className="flex flex-wrap gap-2">
    <button type="button" onClick={()=>select(through,through)} className="rounded border px-3 py-2">{label('آخر يوم سابق','Last old day')}</button>
    <button type="button" onClick={()=>select(nextStart,nextStart)} className="rounded border px-3 py-2">{label('أول يوم جديد','First new day')}</button>
    <label>{label('من','From')} <input type="date" value={from} onChange={e=>select(e.target.value,to)}/></label>
    <label>{label('إلى','To')} <input type="date" value={to} onChange={e=>select(from,e.target.value)}/></label>
    <button type="button" disabled={busy} onClick={()=>void read()} className="rounded border px-3 py-2">{label('عرض كشف الفترة','Read period statement')}</button>
   </div>
   {error&&<p role="alert">{error}</p>}
   {result&&<><p className="font-bold">{result.period_side==='old'?label('الإقفالات الأصلية المحفوظة','Original saved closings'):label('حركات الفترة الجديدة فقط','New-period movements only')}</p>
    {result.selected_period_start&&result.selected_period_end&&<p className="text-sm">{label('حدود الفترة المحفوظة','Recorded period')}: <bdi>{result.selected_period_start} – {result.selected_period_end}</bdi></p>}
    <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm"><thead><tr>{[label('التاريخ','Date'),label('الحركة','Movement'),label('كاش','Cash'),label('فيزا','Card'),label('بنك','Bank'),label('التقرير','Report')].map(h=><th key={h} className="p-2 text-start">{h}</th>)}</tr></thead>
     <tbody>{result.rows?.map((row,i)=><tr key={row.daily_close_id??row.business_date+'-'+i}><td className="p-2">{row.business_date}</td><td>{row.kind==='close'?label('إقفال','Closing'):row.kind==='missing_close'?label('لا يوجد إقفال محفوظ','No saved close'):row.kind==='unverified_close'?label('إقفال محفوظ غير مثبت','Unverified saved close'):label('تحويل','Transfer')}</td><td>{row.kind==='missing_close'||row.kind==='unverified_close'?'—':money(row.cash)}</td><td>{row.kind==='missing_close'||row.kind==='unverified_close'?'—':money(row.card)}</td><td>{row.kind==='missing_close'||row.kind==='unverified_close'?'—':money(row.bank)}</td><td>{row.kind==='close'&&row.daily_close_id&&<button type="button" className="rounded border px-2" onClick={()=>onOpenRecord(row)}>{label('التقرير','Report')}</button>}</td></tr>)}</tbody></table></div>
    {result.period_side==='new'&&result.reporting_ending&&<dl data-testid="fiscal-reporting-ending" className="grid grid-cols-3 gap-2"><div><dt>{label('كاش التقرير','Reporting cash')}</dt><dd>{money(result.reporting_ending.cash)}</dd></div><div><dt>{label('فيزا التقرير','Reporting card')}</dt><dd>{money(result.reporting_ending.card)}</dd></div><div><dt>{label('بنك التقرير','Reporting bank')}</dt><dd>{money(result.reporting_ending.bank)}</dd></div></dl>}
   </>}
  </>}
 </section>;
}
