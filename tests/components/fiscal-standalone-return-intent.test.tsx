/** UI-only contract harness: no application code, API or financial call. */
import {createHash,randomUUID} from 'node:crypto';
import {useEffect,useRef,useState} from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

type Scope={organization:string;branch:string;actor:string;purchase:string};
type Payload={items:{purchase_item_id:string;quantity:number}[];reason:string};
type Receipt={success:boolean;operation_id?:string;journal_id?:string;ledger_ids?:string[];replay?:boolean};
type Request={operation_id:string;scope:Scope;payload:Payload};
type Stored={id:string;digest:string;state:'pending'|'confirmed'};
type StorageLike=Pick<Storage,'getItem'|'setItem'>;
const keyOf=(s:Scope)=>'qa-return-intent:'+JSON.stringify([s.organization,s.branch,s.actor,s.purchase]);
const normalize=(p:Payload)=>({items:[...p.items].sort((a,b)=>a.purchase_item_id.localeCompare(b.purchase_item_id)),reason:p.reason});
// Node adapter for this test-only browser harness. Real runtime must use
// WebCrypto and reviewed durable status protocol, not this test fixture.
const digestOf=(s:Scope,p:Payload)=>createHash('sha256').update(JSON.stringify([s.organization,s.branch,s.actor,s.purchase,normalize(p)])).digest('hex');
function read(store:StorageLike,key:string):Stored|null{
 const raw=store.getItem(key);if(raw===null)return null;
 const x=JSON.parse(raw) as Stored;
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x.id)||!/^[0-9a-f]{64}$/.test(x.digest)||!['pending','confirmed'].includes(x.state))throw Error('unverified local request receipt');
 return x;
}
function IntentPanel({scope,payload,send,newId,store=sessionStorage}:{scope:Scope;payload:Payload;send:(r:Request)=>Promise<Receipt>;newId:()=>string;store?:StorageLike}){
 const key=keyOf(scope),digest=digestOf(scope,payload);
 const alive=useRef(true),busy=useRef(false);
 const [text,setText]=useState(()=>{
  try{return read(store,key)?.state==='pending'?'Pending review. No automatic resubmission.':'Confirm a new return.';}
  catch{return 'Local request evidence unavailable. No submission.';}
 });
 const [sending,setSending]=useState(false);
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
 const show=(message:string)=>{if(alive.current)setText(message);};
 async function submit(retry:boolean){
  if(busy.current)return;
  let record:Stored;
  try{
   const prior=read(store,key);
   if(retry){
    if(!prior||prior.state!=='pending'||prior.digest!==digest){show('Exact pending request required. No submission.');return;}
    record=prior;
   }else{
    if(prior?.state==='pending'){show('Previous request unresolved. Retry or review it first.');return;}
    record={id:newId(),digest,state:'pending'};
    // Persist before dispatch. Never transmit an operation ID that could
    // become unrecoverable after a navigation/refresh.
    store.setItem(key,JSON.stringify(record));
    if(JSON.stringify(read(store,key))!==JSON.stringify(record))throw Error('request evidence unavailable');
   }
  }catch{show('Local request evidence unavailable. No submission.');return;}
  busy.current=true;setSending(true);show('Submitting confirmed return.');
  try{
   const result=await send({operation_id:record.id,scope,payload:normalize(payload)});
   // A transport response is not proof without matching immutable receipt.
   if(!result.success||result.operation_id!==record.id||!result.journal_id||!result.ledger_ids?.length)throw Error('uncertain result');
   const current=read(store,key);
   if(current?.id!==record.id||current.digest!==record.digest)throw Error('local request changed');
   store.setItem(key,JSON.stringify({...record,state:'confirmed'}));
   show('Return recorded. Confirm a distinct intent to submit another.');
  }catch{show('Outcome uncertain. Retry the same request or review status.');}
  finally{busy.current=false;if(alive.current)setSending(false);}
 }
 function cancel(){
  try{show(read(store,key)?.state==='pending'?'Pending request retained. Review before another return.':'Cancelled. No request submitted.');}
  catch{show('Local request evidence unavailable. No submission.');}
 }
 return <section aria-label="QA only return intent">
   <p role="status">{text}</p>
   <button type="button" disabled={sending} onClick={()=>void submit(false)}>Confirm new return</button>
   <button type="button" disabled={sending} onClick={()=>void submit(true)}>Retry same return</button>
   <button type="button" onClick={cancel}>Cancel</button>
 </section>;
}
function ScopedIntentPanel(props:Parameters<typeof IntentPanel>[0]){
 return <IntentPanel key={keyOf(props.scope)} {...props}/>;
}
const scope:Scope={organization:'qa-org-a',branch:'qa-branch-a',actor:'qa-owner-a',purchase:'qa-purchase-a'};
const payload:Payload={items:[{purchase_item_id:'qa-line-2',quantity:.25},{purchase_item_id:'qa-line-1',quantity:.5}],reason:'QA private reason'};
const receipt=(r:Request,replay=false):Receipt=>({success:true,operation_id:r.operation_id,journal_id:'qa-journal-'+r.operation_id,ledger_ids:['qa-ledger-'+r.operation_id],replay});
function deferred<T>(){let resolve!:(v:T)=>void,reject!:(e:Error)=>void;const promise=new Promise<T>((res,rej)=>{resolve=res;reject=rej;});return {promise,resolve,reject};}
const button=(label:string)=>screen.getByRole('button',{name:label});
describe('standalone return intention lifecycle (test-only UI)',()=>{
 beforeEach(()=>sessionStorage.clear());
 afterEach(()=>cleanup());
 it('cancel generates no ID; one confirmation persists once, double click blocked, uncertain retry uses same exact ID, a distinct confirmation creates new ID',async()=>{
  const make=vi.fn(()=>randomUUID()),pending=deferred<Receipt>();
  const send=vi.fn<(r:Request)=>Promise<Receipt>>().mockImplementationOnce(()=>pending.promise).mockImplementation(async r=>receipt(r,true));
  render(<ScopedIntentPanel scope={scope} payload={payload} send={send} newId={make}/>);
  fireEvent.click(button('Cancel'));expect(make).not.toHaveBeenCalled();expect(send).not.toHaveBeenCalled();
  fireEvent.click(button('Confirm new return'));fireEvent.click(button('Confirm new return'));
  expect(send).toHaveBeenCalledTimes(1);expect(make).toHaveBeenCalledTimes(1);
  const first=send.mock.calls[0][0],stored=read(sessionStorage,keyOf(scope))!;
  expect(stored).toMatchObject({id:first.operation_id,state:'pending'});
  expect(sessionStorage.getItem(keyOf(scope))).not.toContain(payload.reason);
  expect(sessionStorage.getItem(keyOf(scope))).not.toContain('qa-line-1');
  expect(first.payload).toEqual(normalize(payload));
  fireEvent.click(button('Cancel'));expect(read(sessionStorage,keyOf(scope))?.id).toBe(first.operation_id);
  await act(async()=>{pending.reject(Error('connection lost'));await pending.promise.catch(()=>{});});
  await waitFor(()=>expect(screen.getByRole('status')).toHaveTextContent('Outcome uncertain'));
  fireEvent.click(button('Confirm new return'));expect(send).toHaveBeenCalledTimes(1);expect(make).toHaveBeenCalledTimes(1);
  fireEvent.click(button('Retry same return'));
  await waitFor(()=>expect(screen.getByRole('status')).toHaveTextContent('Return recorded'));
  expect(send.mock.calls[1][0]).toEqual(first);expect(make).toHaveBeenCalledTimes(1);
  expect(read(sessionStorage,keyOf(scope))?.state).toBe('confirmed');
  fireEvent.click(button('Confirm new return'));
  await waitFor(()=>expect(send).toHaveBeenCalledTimes(3));
  expect(make).toHaveBeenCalledTimes(2);expect(send.mock.calls[2][0].operation_id).not.toBe(first.operation_id);
 });
 it('refresh never resubmits automatically; a changed payload cannot reuse pending ID, exact retry after remount receives matching replay',async()=>{
  const make=vi.fn(()=>randomUUID()),pending=deferred<Receipt>();
  const send=vi.fn<(r:Request)=>Promise<Receipt>>().mockImplementationOnce(()=>pending.promise).mockImplementation(async r=>receipt(r,true));
  const firstPanel=render(<ScopedIntentPanel scope={scope} payload={payload} send={send} newId={make}/>);
  fireEvent.click(button('Confirm new return'));const first=send.mock.calls[0][0];
  firstPanel.unmount();
  const wrong={...payload,reason:'changed synthetic reason'};
  const wrongPanel=render(<ScopedIntentPanel scope={scope} payload={wrong} send={send} newId={make}/>);
  expect(screen.getByRole('status')).toHaveTextContent('Pending review');
  expect(send).toHaveBeenCalledTimes(1);
  fireEvent.click(button('Retry same return'));expect(screen.getByRole('status')).toHaveTextContent('Exact pending request required');
  fireEvent.click(button('Confirm new return'));expect(send).toHaveBeenCalledTimes(1);
  wrongPanel.unmount();
  const reordered={...payload,items:[...payload.items].reverse()};
  render(<ScopedIntentPanel scope={scope} payload={reordered} send={send} newId={make}/>);
  expect(send).toHaveBeenCalledTimes(1);
  fireEvent.click(button('Retry same return'));
  await waitFor(()=>expect(screen.getByRole('status')).toHaveTextContent('Return recorded'));
  expect(send.mock.calls[1][0]).toEqual(first);expect(make).toHaveBeenCalledTimes(1);
  await act(async()=>{pending.resolve(receipt(first));await pending.promise;});
  expect(read(sessionStorage,keyOf(scope))?.id).toBe(first.operation_id);
 });
 it('scope change retires prior UI result, no cross-actor/branch retry; storage failure prevents any dispatch',async()=>{
  const make=vi.fn(()=>randomUUID()),pending=deferred<Receipt>();
  const send=vi.fn<(r:Request)=>Promise<Receipt>>().mockImplementationOnce(()=>pending.promise).mockImplementation(async r=>receipt(r));
  const a=render(<ScopedIntentPanel scope={scope} payload={payload} send={send} newId={make}/>);
  fireEvent.click(button('Confirm new return'));const first=send.mock.calls[0][0];
  const other={...scope,actor:'qa-owner-b',branch:'qa-branch-b'};
  a.rerender(<ScopedIntentPanel scope={other} payload={payload} send={send} newId={make}/>);
  fireEvent.click(button('Retry same return'));expect(send).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('status')).toHaveTextContent('Exact pending request required');
  await act(async()=>{pending.resolve(receipt(first));await pending.promise;});
  expect(screen.getByRole('status')).toHaveTextContent('Exact pending request required');
  expect(read(sessionStorage,keyOf(other))).toBeNull();a.unmount();
  const unavailable={getItem:()=>null,setItem:()=>{throw Error('storage unavailable');}};
  render(<ScopedIntentPanel scope={other} payload={payload} send={send} newId={make} store={unavailable}/>);
  fireEvent.click(button('Confirm new return'));expect(send).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('status')).toHaveTextContent('No submission');
 });
 it('mismatched response never marks pending request confirmed or allows a new ID',async()=>{
  const make=vi.fn(()=>randomUUID());
  const send=vi.fn<(r:Request)=>Promise<Receipt>>().mockImplementation(async r=>({...receipt(r),operation_id:randomUUID()}));
  render(<ScopedIntentPanel scope={scope} payload={payload} send={send} newId={make}/>);
  fireEvent.click(button('Confirm new return'));
  await waitFor(()=>expect(screen.getByRole('status')).toHaveTextContent('Outcome uncertain'));
  expect(read(sessionStorage,keyOf(scope))?.state).toBe('pending');
  fireEvent.click(button('Confirm new return'));expect(make).toHaveBeenCalledTimes(1);expect(send).toHaveBeenCalledTimes(1);
 });
});
