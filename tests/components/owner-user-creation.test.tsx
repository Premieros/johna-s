import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { UsersPage } from '@/features/admin/pages/UsersPage';

const m = vi.hoisted(() => ({
  create: vi.fn(), access: vi.fn(), audit: vi.fn(), toast: vi.fn(), refresh: vi.fn(),
  permissions: new Set(['users.create','users.view','users.branches.manage','pos.view']),
}));
vi.mock('@/api', () => ({admin: {createUser:m.create}}));
vi.mock('@/lib/audit', () => ({logAudit:m.audit}));
vi.mock('@/lib/permissions', () => ({ ROLE_META:{},useCan:()=> (key:string)=>m.permissions.has(key) }));
vi.mock('@/context/AuthContext', () => ({useAuth:()=>({user:{id:'owner',role:'owner',branch_id:'a'}})}));
vi.mock('@/context/LanguageContext', () => ({useLanguage:()=>({lang:'en',t:(key:string)=>key})}));
vi.mock('@/context/RolesContext', () => ({useRoles:()=>({loading:false,roleMeta:{},rolesList:[
  {role:'cashier',scope:'global',is_active:true,permissions:['pos.view']},
  {role:'cap_a',scope:'branch',branch_id:'a',is_active:true,permissions:['pos.view']},
  {role:'cap_b',scope:'branch',branch_id:'b',is_active:true,permissions:['pos.view']},
  {role:'super_admin',scope:'global',is_active:true,permissions:[]},
  {role:'unowned',scope:'global',is_active:true,permissions:['accounts.manage']},
]})}));
vi.mock('@/components/Toast', () => ({useToast:()=>({show:m.toast})}));
vi.mock('@/hooks/useBranches', () => ({useBranches:()=>({loading:false,branches:[{id:'a',name:'Branch A'},{id:'b',name:'Branch B'}]})}));
vi.mock('@/hooks/usePaginatedRows', () => ({usePaginatedRows:()=>({rows:[],loading:false,total:0,hasMore:false,loadingMore:false,loadMore:vi.fn(),refresh:m.refresh})}));
vi.mock('@/features/admin/services/userAccessData', () => ({loadUserBranchAccess:vi.fn(),updateUserProfile:vi.fn(),saveUserBranchAccess:m.access}));
beforeEach(()=>{vi.clearAllMocks();m.create.mockResolvedValue({data:{success:true,user_id:'new-user'},error:null});m.access.mockResolvedValue({success:true});m.audit.mockResolvedValue(undefined);m.refresh.mockResolvedValue(undefined);});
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
