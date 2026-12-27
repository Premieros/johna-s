import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { UsersPage } from '@/features/admin/pages/UsersPage';
import type { AppUser } from '@/lib/types';
import { userFacingErrorMessage } from '@/lib/userFacingError';
import { reportUserIssue } from '@/lib/userIssueTelemetry';

const m = vi.hoisted(() => ({
  create: vi.fn(), access: vi.fn(), audit: vi.fn(), toast: vi.fn(), refresh: vi.fn(),
  profile: vi.fn(), loadAccess: vi.fn(), record: vi.fn(), lang:'en' as 'ar' | 'en', rows: [] as AppUser[],
  permissions: new Set(['users.create','users.view','users.branches.manage','pos.view']),
}));
vi.mock('@/api', () => ({admin: {createUser:m.create,recordUserIssue:m.record}}));
vi.mock('@/lib/audit', () => ({logAudit:m.audit}));
vi.mock('@/lib/permissions', () => ({ ROLE_META:{},useCan:()=> (key:string)=>m.permissions.has(key) }));
vi.mock('@/context/AuthContext', () => ({useAuth:()=>({user:{id:'owner',role:'owner',branch_id:'a'}})}));
vi.mock('@/context/LanguageContext', () => ({useLanguage:()=>({lang:m.lang,t:(key:string)=>key})}));
vi.mock('@/context/RolesContext', () => ({useRoles:()=>({loading:false,roleMeta:{},rolesList:[
  {role:'cashier',scope:'global',is_active:true,permissions:['pos.view']},
  {role:'cap_a',scope:'branch',branch_id:'a',is_active:true,permissions:['pos.view']},
  {role:'cap_b',scope:'branch',branch_id:'b',is_active:true,permissions:['pos.view']},
  {role:'super_admin',scope:'global',is_active:true,permissions:[]},
  {role:'unowned',scope:'global',is_active:true,permissions:['accounts.manage']},
]})}));
vi.mock('@/components/Toast', () => ({useToast:()=>({show:m.toast})}));
vi.mock('@/lib/activeBranch', () => ({getActiveBranchId:()=> 'a'}));
vi.mock('@/hooks/useBranches', () => ({useBranches:()=>({loading:false,branches:[{id:'a',name:'Branch A'},{id:'b',name:'Branch B'}]})}));
vi.mock('@/hooks/usePaginatedRows', () => ({usePaginatedRows:()=>({rows:m.rows,loading:false,total:m.rows.length,hasMore:false,loadingMore:false,loadMore:vi.fn(),refresh:m.refresh})}));
vi.mock('@/features/admin/services/userAccessData', () => ({loadUserBranchAccess:m.loadAccess,updateUserProfile:m.profile,saveUserBranchAccess:m.access}));
beforeEach(()=>{vi.clearAllMocks();m.rows=[];m.lang='en';m.record.mockResolvedValue({});m.permissions.delete('users.manage');m.profile.mockResolvedValue(undefined);m.loadAccess.mockResolvedValue(['a']);m.create.mockResolvedValue({data:{success:true,user_id:'new-user'},error:null});m.access.mockResolvedValue({success:true});m.audit.mockResolvedValue(undefined);m.refresh.mockResolvedValue(undefined);});
afterEach(cleanup);

it('selects roles for precisely the target branch, preserves the form, and submits once as an owner', async()=>{
  render(<MemoryRouter><UsersPage/></MemoryRouter>);
  fireEvent.click(screen.getByTestId('users-add'));
  const modal = within(screen.getByRole('dialog',{name:'addUser'}));
  const roles = modal.getByLabelText('role');
  expect(modal.getByRole('option',{name:'cap_a'})).toBeInTheDocument();
  expect(modal.queryByRole('option',{name:'cap_b'})).not.toBeInTheDocument();
  expect(modal.queryByRole('option',{name:'super_admin'})).not.toBeInTheDocument();
  expect(modal.queryByRole('option',{name:'unowned'})).not.toBeInTheDocument();
  fireEvent.change(roles,{target:{value:'cap_a'}});
  fireEvent.change(modal.getByLabelText('fullName'),{target:{value:'CI user'}});
  fireEvent.change(modal.getByLabelText('username'),{target:{value:'ci-user'}});
  fireEvent.change(modal.getByLabelText('email'),{target:{value:'ci-user@example.invalid'}});
  fireEvent.change(modal.getByLabelText('pin'),{target:{value:'1234'}});
  fireEvent.change(modal.getByLabelText('branch'),{target:{value:'b'}});
  expect(roles).toHaveValue('');
  expect(modal.getByRole('option',{name:'cap_b'})).toBeInTheDocument();
  expect(modal.queryByRole('option',{name:'cap_a'})).not.toBeInTheDocument();
  expect(modal.getByLabelText('fullName')).toHaveValue('CI user');
  const save=modal.getByRole('button',{name:'save'});
  expect(save).toBeDisabled();
  fireEvent.change(roles,{target:{value:'cap_b'}});
  let finish:(value:unknown)=>void=()=>{};
  m.create.mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
  fireEvent.click(save);
  fireEvent.click(save);
  expect(save).toBeDisabled();
  expect(m.create).toHaveBeenCalledExactlyOnceWith({
    p_email:'ci-user@example.invalid',p_password:'1234',p_full_name:'CI user',
    p_role:'cap_b',p_branch_id:'b',p_is_active:true,p_username:'ci-user',
  });
  finish({data:{success:true,user_id:'new-user'},error:null});
  await waitFor(()=>expect(screen.queryByRole('dialog',{name:'addUser'})).not.toBeInTheDocument());
  await waitFor(()=>expect(m.audit).toHaveBeenCalledWith('create','users','new-user',{email:'ci-user@example.invalid',branch_ids:['b']}));
  expect(m.access).not.toHaveBeenCalled(); // primary grant is created in the native RPC
});

const providerFailure = {code:'57014',message:'canceling statement due to statement timeout',details:'synthetic confidential detail',hint:'synthetic private hint'};

function fillNewUser() {
  fireEvent.click(screen.getByTestId('users-add'));
  const modal = within(screen.getByRole('dialog',{name:'addUser'}));
  fireEvent.change(modal.getByLabelText('fullName'),{target:{value:'CI user'}});
  fireEvent.change(modal.getByLabelText('username'),{target:{value:'ci-user'}});
  fireEvent.change(modal.getByLabelText('email'),{target:{value:'ci-user@example.invalid'}});
  fireEvent.change(modal.getByLabelText('pin'),{target:{value:'1234'}});
  fireEvent.click(modal.getByRole('checkbox',{name:'Branch B'}));
  fireEvent.click(modal.getByRole('button',{name:'save'}));
}

function setExistingUser() {
  m.rows=[{id:'existing',email:'sample@example.invalid',username:'sample',full_name:'Sample',role:'cashier',branch_id:'a',is_active:true,created_at:'2026-12-26T00:00:00Z'}];
  m.permissions.add('users.manage');
}

async function editExistingUser() {
  fireEvent.click(screen.getAllByTitle('edit')[0]);
  return within(await screen.findByRole('dialog',{name:'edit'}));
}

it('reports a confirmed new account separately from uncertain optional grants without exposing provider detail',async()=>{
  m.access.mockRejectedValueOnce(providerFailure);
  render(<MemoryRouter><UsersPage/></MemoryRouter>);
  fillNewUser();
  await waitFor(()=>expect(m.toast).toHaveBeenCalledWith('User created, but branch access was not confirmed. Check the user’s assigned branches before saving again.','error',{source:{code:'57014'},operation:'write',action:'user_branch_access_create'}));
  expect(m.create).toHaveBeenCalledTimes(1);
  expect(m.access).toHaveBeenCalledExactlyOnceWith('new-user',['a','b']);
  expect(m.refresh).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('dialog',{name:'addUser'})).not.toBeInTheDocument();
  expect(m.audit).not.toHaveBeenCalled();
  expect(JSON.stringify(m.toast.mock.calls)).not.toMatch(/\[object Object\]|synthetic confidential detail|synthetic private hint/);
  const [message,,context] = m.toast.mock.calls[0];
  expect(userFacingErrorMessage(message,'en',context)).toBe(message);
  await reportUserIssue(context.source,{action:context.action});
  expect(m.record).toHaveBeenCalledWith(expect.objectContaining({p_error_code:'SQLSTATE_57014',p_action:'user_branch_access_create',p_issue_kind:'technical'}));
  expect(JSON.stringify(m.record.mock.calls)).not.toMatch(/\[object Object\]|synthetic confidential detail|synthetic private hint/);
});

it('keeps the user editor and does not attempt branch updates if the profile write is uncertain',async()=>{
  setExistingUser();
  m.profile.mockRejectedValueOnce(providerFailure);
  render(<MemoryRouter><UsersPage/></MemoryRouter>);
  const modal=await editExistingUser();
  fireEvent.click(modal.getByRole('button',{name:'save'}));
  await waitFor(()=>expect(m.toast).toHaveBeenCalledWith('User profile update was not confirmed. Check the user’s current details before saving again.','error',{source:{code:'57014'},operation:'write',action:'user_profile_save'}));
  expect(m.profile).toHaveBeenCalledTimes(1);
  expect(m.access).not.toHaveBeenCalled();
  expect(m.audit).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog',{name:'edit'})).toBeInTheDocument();
  expect(JSON.stringify(m.toast.mock.calls)).not.toMatch(/\[object Object\]|synthetic confidential detail|synthetic private hint/);
});

it('reports optional grants failure after a profile submission with safe telemetry only',async()=>{
  setExistingUser();
  m.access.mockRejectedValueOnce({code:'UNTRUSTED_VALUE',message:'synthetic confidential detail',hint:'synthetic private hint'});
  render(<MemoryRouter><UsersPage/></MemoryRouter>);
  const modal=await editExistingUser();
  fireEvent.click(modal.getByRole('button',{name:'save'}));
  await waitFor(()=>expect(m.toast).toHaveBeenCalledWith('User profile update was submitted, but branch access was not confirmed. Check the user’s details and assigned branches before saving again.','error',{source:{code:'CLIENT_ERROR'},operation:'write',action:'user_branch_access_save'}));
  expect(m.profile).toHaveBeenCalledTimes(1);
  expect(m.access).toHaveBeenCalledExactlyOnceWith('existing',['a']);
  expect(m.audit).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog',{name:'edit'})).toBeInTheDocument();
  expect(JSON.stringify(m.toast.mock.calls)).not.toMatch(/\[object Object\]|UNTRUSTED_VALUE|synthetic confidential detail|synthetic private hint/);
});

it('confirms a successful profile and branch access update once',async()=>{
  setExistingUser();
  render(<MemoryRouter><UsersPage/></MemoryRouter>);
  const modal=await editExistingUser();
  fireEvent.click(modal.getByRole('button',{name:'save'}));
  await waitFor(()=>expect(m.toast).toHaveBeenCalledWith('saveSuccess','success'));
  expect(m.profile).toHaveBeenCalledTimes(1);
  expect(m.access).toHaveBeenCalledExactlyOnceWith('existing',['a']);
  expect(m.audit).toHaveBeenCalledTimes(1);
  expect(m.refresh).toHaveBeenCalledTimes(1);
});

it('keeps the Arabic branch-only returned failure understandable without claiming the profile changed',async()=>{
  setExistingUser();
  m.lang='ar';
  m.permissions.delete('users.manage');
  m.access.mockResolvedValueOnce({success:false,error:'BRANCH_ACCESS_DENIED',detail:'synthetic confidential detail'});
  render(<MemoryRouter><UsersPage/></MemoryRouter>);
  const modal=await editExistingUser();
  fireEvent.click(modal.getByRole('button',{name:'save'}));
  await waitFor(()=>expect(m.toast).toHaveBeenCalledWith('لم يتأكد حفظ صلاحيات الفروع. راجع الفروع الممنوحة للمستخدم قبل الحفظ مرة أخرى.','error',{source:{code:'BRANCH_ACCESS_DENIED'},operation:'write',action:'user_branch_access_save'}));
  const [message,,context]=m.toast.mock.calls[0];
  expect(userFacingErrorMessage(message,'ar',context)).toBe(message);
  expect(m.profile).not.toHaveBeenCalled();
  expect(m.access).toHaveBeenCalledTimes(1);
  expect(m.audit).not.toHaveBeenCalled();
  await reportUserIssue(context.source,{action:context.action});
  expect(m.record).toHaveBeenCalledWith(expect.objectContaining({p_error_code:'BRANCH_ACCESS_DENIED',p_action:'user_branch_access_save',p_issue_kind:'expected'}));
  expect(JSON.stringify(m.record.mock.calls)).not.toContain('synthetic confidential detail');
});
