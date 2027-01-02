import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {OwnerOfflineDrainBarrier} from '../../src/features/reporting/OwnerOfflineDrainBarrier';
import {FiscalOfflineDrainReview} from '../../src/features/pos/components/settings/FiscalOfflineDrainReview';
const m=vi.hoisted(()=>({prepare:vi.fn(),status:vi.fn(),register:vi.fn(),list:vi.fn(),ack:vi.fn(),local:vi.fn()}));
vi.mock('@/api',()=>({accounting:{prepareFiscalOwnerOfflineBarrier:m.prepare,getFiscalOwnerOfflineBarrierStatus:m.status,registerFiscalOfflineDevice:m.register,getFiscalOfflineDeviceBarriers:m.list,ackFiscalOfflineDrain:m.ack}}));
vi.mock('@/core/offline/fiscalOfflineDrainEvidence',()=>({readFiscalLocalDrainEvidence:m.local}));
const branch='branch-A',actor='actor-A',key='sale:qa-committed-1234';
const roster={success:true,barrier_reference:'barrier',registry_digest:'a'.repeat(32),registered_device_count:2,legacy_unknown_clients:true,offline_lease_enforced:false,ready:false};
describe('actual owner and POS drain review controls (candidate only)',()=>{
 beforeEach(()=>{vi.resetAllMocks();localStorage.clear();});afterEach(()=>cleanup());
 it('shows owner roster counts, missing acknowledgments, and still no close',async()=>{
  m.prepare.mockResolvedValue({data:roster,error:null});m.status.mockResolvedValue({data:{...roster,current_registered_device_count:2,roster_changed:false,acknowledged_device_count:1,local_clear_candidate_count:1,pending_device_count:1,observed_unresolved_count:0,unverified_receipt_count:0,whole_branch_verified:false,receipt_payload_verified:false,local_queues_frozen:false},error:null});
  render(<OwnerOfflineDrainBarrier branch={branch} scopeReference="scope" scopeDigest={'b'.repeat(32)} ar={false} disabled={false}/>);
  fireEvent.click(screen.getByRole('button',{name:'Prepare device roster'}));expect(await screen.findByText('Registered devices: 2')).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:'Refresh device review'}));expect(await screen.findByText(/Awaiting review: 1/)).toBeVisible();
  expect(screen.getByText('The period cannot be sealed from this review alone.')).toBeVisible();
  expect(m.status).toHaveBeenCalledWith(expect.objectContaining({p_scope_id:'scope',p_barrier_reference:'barrier'}),expect.anything());
 });
 it('requires locally persisted registration and strict queue evidence before sending; counts only',async()=>{
  m.register.mockResolvedValue({data:{success:true,device_reference:'device',branch_id:branch,registered_only:true,offline_lease_enforced:false,ready:false},error:null});
  m.list.mockResolvedValue({data:{success:true,branch_id:branch,rows:[{barrier_reference:'barrier',period_start:'2026-12-01',through_date:'2026-12-31',roster_changed:false}],local_queues_frozen:false,ready:false},error:null});
  m.local.mockResolvedValueOnce({available:false,branchId:branch,reason:'LOCAL_OUTBOX_READ_FAILED',wholeBranchVerified:false}).mockResolvedValueOnce({available:true,branchId:branch,pendingSales:0,pendingLegacySales:0,unverifiedOrders:0,unknownScopeOrShape:0,unverifiedSyncedSales:0,receiptCandidateKeys:[key],localCandidateClear:true,localQueuesFrozen:false,wholeBranchVerified:false});
  m.ack.mockResolvedValue({data:{success:true,ack_reference:'ack',unresolved_count:0,verified_receipt_count:1,receipt_candidate_count:1,local_candidate_clear:true,local_queues_frozen:false,receipt_payload_verified:false,whole_branch_verified:false,ready:false},error:null});
  render(<FiscalOfflineDrainReview branchId={branch} actorId={actor} ar={false} onClose={()=>{}}/>);
  fireEvent.click(screen.getByRole('button',{name:'Register device / refresh periods'}));
  fireEvent.change(await screen.findByRole('combobox'),{target:{value:'barrier'}});
  fireEvent.click(screen.getByRole('button',{name:'Inspect queues and report'}));expect(await screen.findByRole('alert')).toHaveTextContent('not considered empty');expect(m.ack).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Inspect queues and report'}));expect(await screen.findByRole('status')).toHaveTextContent('Complete device coverage remains unverified.');
  expect(m.ack).toHaveBeenCalledWith(expect.objectContaining({p_branch_id:branch,p_device_reference:'device',p_barrier_reference:'barrier',p_counts:[0,0,0,0,0],p_receipt_candidates:[key]}),expect.anything());
 });
});
