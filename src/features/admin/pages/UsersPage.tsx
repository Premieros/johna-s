import { useMemo, useRef, useState } from 'react';
import { Edit2, Plus, Shield, Trash2 } from 'lucide-react';
import * as api from '@/api';
import { useLanguage } from '@/context/LanguageContext';
import { useToast } from '@/components/Toast';
import { DesignSurface, DesignPageHeader } from '@/components/design/DesignSurface';
import { DesignSearch } from '@/components/design/DesignSearch';
import { DesignPanel } from '@/components/design/DesignPanel';
import { DesignPagination } from '@/components/design/DesignPagination';
import { DataTable, type Column } from '@/components/DataTable';
import { Button } from '@/components/Button';
import { Input, Select } from '@/components/Input';
import { Modal } from '@/components/Modal';
import { BranchBadge } from '@/components/BranchBadge';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { formatDate } from '@/lib/format';
import { logAudit } from '@/lib/audit';
import { useAuth } from '@/context/AuthContext';
import { useRoles } from '@/context/RolesContext';
import { ROLE_META, useCan } from '@/lib/permissions';
import { useBranches } from '@/hooks/useBranches';
import { usePaginatedRows } from '@/hooks/usePaginatedRows';
import type { AppUser } from '@/lib/types';
import { loadUserBranchAccess, saveUserBranchAccess, updateUserProfile } from '../services/userAccessData';

// Preserve a bounded, recognized cause without passing provider text, details,
// or hints to the toast or telemetry. Unknown codes remain explicitly unknown.
const USER_ACCESS_ERROR_CODES = new Set([
  '57014', '55P03', '40P01', '40001', '23505', '23503', '23514',
  '42501', '42P01', '42703', 'PERMISSION_DENIED', 'BRANCH_ACCESS_DENIED',
]);
function safeUserAccessErrorSource(error: unknown): { code: string } {
  const value = error !== null && typeof error === 'object' ? error as Record<string, unknown> : {};
  const code = typeof value.code === 'string' ? value.code : value.error;
  return { code: typeof code === 'string' && USER_ACCESS_ERROR_CODES.has(code) ? code : 'CLIENT_ERROR' };
}

export function UsersPage() {
  const { t, lang } = useLanguage();
  const isAr = lang === 'ar';
  const { show } = useToast();
  const showUserAccessError = (error: unknown, action: 'user_profile_save' | 'user_branch_access_create' | 'user_branch_access_save', profileSubmitted = false) => {
    const message = action === 'user_branch_access_create'
      ? (isAr ? 'تم إنشاء المستخدم، لكن لم يتأكد حفظ صلاحيات الفروع. راجع الفروع الممنوحة له قبل الحفظ مرة أخرى.' : 'User created, but branch access was not confirmed. Check the user’s assigned branches before saving again.')
      : action === 'user_profile_save'
        ? (isAr ? 'لم يتأكد حفظ بيانات المستخدم. راجع بياناته الحالية قبل الحفظ مرة أخرى.' : 'User profile update was not confirmed. Check the user’s current details before saving again.')
        : profileSubmitted
          ? (isAr ? 'أُرسل تعديل بيانات المستخدم، لكن لم يتأكد حفظ صلاحيات الفروع. راجع بياناته وفروعه قبل الحفظ مرة أخرى.' : 'User profile update was submitted, but branch access was not confirmed. Check the user’s details and assigned branches before saving again.')
          : (isAr ? 'لم يتأكد حفظ صلاحيات الفروع. راجع الفروع الممنوحة للمستخدم قبل الحفظ مرة أخرى.' : 'Branch access was not confirmed. Check the assigned branches before saving again.');
    show(message, 'error', { source: safeUserAccessErrorSource(error), operation: 'write', action });
  };
  const { user: me } = useAuth();
  const { roleMeta, rolesList, loading: rolesLoading } = useRoles();
  const can = useCan();
  const canManageUsers = can('users.manage');
  const canCreateUsers = can('users.create');
  const canManageBranches = can('users.branches.manage');
  const canOpenUserEditor = canManageUsers || canManageBranches;
  const isPlatformAdmin = me?.role === 'super_admin';
  const { branches, loading: branchesLoading } = useBranches();
  const allowedBranchScope = useMemo(
    () => isPlatformAdmin ? undefined : branches.map((branch) => `branch_id.eq.${branch.id}`).join(','),
    [branches, isPlatformAdmin],
  );
  const { rows: items, loading, total, hasMore, loadMore, loadingMore, refresh: reloadUsers } = usePaginatedRows<AppUser>({
    table: 'users',
    select: '*',
    order: { column: 'created_at', ascending: false },
    // Permissions answer "what can the user do". Branch scope answers "where".
    // Never let users.manage/users.view widen visibility beyond branches already
    // visible to the signed-in user.
    or: allowedBranchScope,
    enabled: isPlatformAdmin || (!branchesLoading && branches.length > 0),
    pageSize: 100,
  });
  const [search, setSearch] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<AppUser | null>(null);
  const [form, setForm] = useState({ full_name: '', username: '', role: 'cashier', branch_id: '', is_active: true });
  const [newPassword, setNewPassword] = useState('');
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [addModal, setAddModal] = useState(false);
  const [addSaving, setAddSaving] = useState(false);
  const createInFlight = useRef(false);
  const [addForm, setAddForm] = useState({ full_name: '', username: '', email: '', password: '', role: 'cashier', branch_id: '', is_active: true });
  const [branchAccessIds, setBranchAccessIds] = useState<string[]>([]);

  const filtered = items.filter((u) => !search || u.email.toLowerCase().includes(search.toLowerCase()) || u.username?.toLowerCase().includes(search.toLowerCase()) || u.full_name?.toLowerCase().includes(search.toLowerCase()));

  const ensurePrimaryBranch = (ids: string[], primaryBranchId: string) => (
    primaryBranchId && !ids.includes(primaryBranchId) ? [...ids, primaryBranchId] : ids
  );

  const openEdit = async (u: AppUser) => {
    if (!canOpenUserEditor) return;
    setEditing(u);
    setForm({ full_name: u.full_name || '', username: u.username || '', role: u.role, branch_id: u.branch_id || '', is_active: u.is_active });
    setNewPassword('');
    if (canManageBranches) {
      try {
        setBranchAccessIds(await loadUserBranchAccess(u.id));
      } catch {
        setBranchAccessIds(u.branch_id ? [u.branch_id] : []);
      }
    } else {
      setBranchAccessIds(u.branch_id ? [u.branch_id] : []);
    }
    setModalOpen(true);
  };

  // The native trigger checks the role against the *target* primary branch
  // and against the caller's own effective permissions, not all visible branches.
  const createRoleOptions = (branchId: string) => {
    if (!branchId || branchesLoading || rolesLoading || !branches.some((b) => b.id === branchId)) return [];
    return rolesList.filter((def) => def.is_active
      && (def.scope === 'global' || def.branch_id === branchId)
      && (isPlatformAdmin || (def.role !== 'super_admin' && def.permissions.every((permission) => can(permission)))))
      .map((def) => def.role);
  };
  const defaultCreateRole = (branchId: string) => {
    const options = createRoleOptions(branchId);
    return options.includes('cashier') ? 'cashier' : '';
  };

  const openAdd = () => {
    if (!canCreateUsers || createInFlight.current) return;
    const defaultBranchId = branches.find((b) => b.id === me?.branch_id)?.id || branches[0]?.id || '';
    setAddForm({ full_name: '', username: '', email: '', password: '', role: defaultCreateRole(defaultBranchId), branch_id: defaultBranchId, is_active: true });
    setBranchAccessIds(defaultBranchId ? [defaultBranchId] : []);
    setAddModal(true);
  };

  const createNewUser = async () => {
    if (createInFlight.current) return;
    if (!canCreateUsers) { show(t('noPermissionToCreateUser'), 'error'); return; }
    const email = addForm.email.trim();
    const username = addForm.username.trim().toLowerCase();
    if (!addForm.full_name || !email || !username || !addForm.password || !addForm.branch_id || !addForm.role) { show(t('required'), 'error'); return; }
    if (!/^\d{4}$/.test(addForm.password)) { show(t('pinInvalid'), 'error'); return; }
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(username)) { show(t('usernameInvalid'), 'error'); return; }
    if (!createRoleOptions(addForm.branch_id).includes(addForm.role)) {
      show(isAr ? 'اختر دورًا مسموحًا به في الفرع المحدد.' : 'Choose an authorized role for the selected branch.', 'error');
      return;
    }
    const auditedBranchIds = canManageBranches
      ? [...new Set(ensurePrimaryBranch(branchAccessIds, addForm.branch_id))]
      : [addForm.branch_id];
    if (auditedBranchIds.some((id) => !branches.some((branch) => branch.id === id))) {
      show(isAr ? 'أحد الفروع لم يعد متاحًا لك. راجع الفروع المحددة.' : 'A selected branch is no longer authorized. Review branch access.', 'error');
      return;
    }
    createInFlight.current = true;
    setAddSaving(true);
    try {
      const { data, error } = await api.admin.createUser({
      p_email: email,
      p_password: addForm.password,
      p_full_name: addForm.full_name,
      p_role: addForm.role,
      p_branch_id: addForm.branch_id,
      p_is_active: addForm.is_active,
      p_username: username,
    });
    if (error) {
      show(isAr ? 'لم يتم تأكيد إنشاء المستخدم. راجع قائمة المستخدمين قبل إعادة المحاولة.' : 'User creation was not confirmed. Check the user list before retrying.', 'error');
      await reloadUsers();
      return;
    }
    const result = data as { success: boolean; error?: string; detail?: string; user_id?: string } | null;
    if (!result?.success) {
      if (result?.error === 'PERMISSION_DENIED') show(t('noPermissionToCreateUser'), 'error');
      else if (result?.error === 'BRANCH_ACCESS_DENIED') show(isAr ? 'ليس لديك صلاحية إنشاء مستخدم في هذا الفرع.' : 'You cannot create a user in this branch.', 'error');
      else if (result?.error === 'USER_CREATION_DISABLED') show(isAr ? 'إنشاء المستخدمين متوقف من إعدادات الإدارة.' : 'New user creation is disabled in administration settings.', 'error');
      else if (result?.error === 'UNKNOWN_ROLE' || result?.detail?.includes('role is not assignable in target branch')) show(isAr ? 'الدور غير متاح للفرع المحدد. اختر دورًا آخر.' : 'The role is unavailable for the selected branch.', 'error');
      else if (result?.detail?.includes('cannot assign role containing permission')) show(isAr ? 'الدور يحتوي صلاحية لا تملك حق منحها.' : 'The role contains a permission you cannot grant.', 'error');
      else if (result?.error === 'EMAIL_TAKEN') show(t('emailAlreadyUsed'), 'error');
      else if (result?.error === 'USERNAME_TAKEN') show(t('usernameTaken'), 'error');
      else show(`${t('unknownErrorCreatingUser')}: ${result?.detail || 'unknown'}`, 'error');
      return;
    }

    // The account is now created. Close this creation form even if the
    // separate optional branch grant fails; repair grants from Edit instead.
    setAddModal(false);
    if (!result.user_id) {
      show(isAr ? 'تم استلام نتيجة غير مكتملة. راجع قائمة المستخدمين.' : 'Incomplete creation result. Check the user list.', 'error');
      await reloadUsers();
      return;
    }

    if (canManageBranches && auditedBranchIds.length > 1) {
      try {
        const accessResult = await saveUserBranchAccess(result.user_id, auditedBranchIds);
        if (!accessResult?.success) {
          showUserAccessError(accessResult, 'user_branch_access_create');
          await reloadUsers();
          return;
        }
      } catch (error) {
        showUserAccessError(error, 'user_branch_access_create');
        await reloadUsers();
        return;
      }
    }

    await logAudit('create', 'users', result.user_id, { email, branch_ids: auditedBranchIds });
    show(t('saveSuccess'), 'success');
    await reloadUsers();
    } catch {
      show(isAr ? 'تعذر تأكيد نتيجة العملية. راجع قائمة المستخدمين قبل إعادة المحاولة.' : 'The outcome could not be confirmed. Check the user list before retrying.', 'error');
      await reloadUsers();
    } finally {
      createInFlight.current = false;
      setAddSaving(false);
    }
  };

  const save = async () => {
    if (!editing || !canOpenUserEditor) return;

    if (canManageUsers) {
      if (!isPlatformAdmin && form.role === 'super_admin') { show(t('noPermissionToCreateUser'), 'error'); return; }

      const isPlatformTarget = editing.role === 'super_admin';
      const demoting = isPlatformTarget && form.role !== 'super_admin';
      const deactivating = isPlatformTarget && editing.is_active && !form.is_active;
      if (demoting || deactivating) {
        const otherPlatformAdmins = items.filter((u) => u.id !== editing.id && u.role === 'super_admin' && u.is_active).length;
        if (otherPlatformAdmins === 0) { show(t('lastAdminWarning'), 'error'); return; }
      }

      const username = form.username.trim().toLowerCase();
      if (!username || !/^[a-z0-9][a-z0-9._-]*$/.test(username)) { show(t('usernameInvalid'), 'error'); return; }
      if (!form.branch_id) { show(t('required'), 'error'); return; }

      const payload = { full_name: form.full_name, username, role: form.role, branch_id: form.branch_id, is_active: form.is_active };
      try {
        await updateUserProfile(editing.id, payload);
      } catch (error) {
        showUserAccessError(error, 'user_profile_save');
        return;
      }

      if (newPassword) {
        if (newPassword.length < 4 || (newPassword.length === 4 && !/^\d{4}$/.test(newPassword))) { show(t('weakPassword'), 'error'); return; }
        const { data: pwData, error: pwError } = await api.admin.updateUserPassword({ p_user_id: editing.id, p_new_password: newPassword });
        if (pwError) { show(`${t('unknownErrorCreatingUser')}: ${pwError.message}`, 'error'); return; }
        const pwResult = pwData as { success: boolean; error?: string; detail?: string } | null;
        if (!pwResult?.success) {
          if (pwResult?.error === 'PERMISSION_DENIED') show(t('noPermissionToCreateUser'), 'error');
          else if (pwResult?.error === 'WEAK_PASSWORD') show(t('weakPassword'), 'error');
          else show(`${t('unknownErrorCreatingUser')}: ${pwResult?.detail || 'unknown'}`, 'error');
          return;
        }
      }
    }

    const branchIds = ensurePrimaryBranch(branchAccessIds, form.branch_id);
    if (canManageBranches) {
      try {
        const accessResult = await saveUserBranchAccess(editing.id, branchIds);
        if (!accessResult?.success) {
          showUserAccessError(accessResult, 'user_branch_access_save', canManageUsers);
          return;
        }
      } catch (error) {
        showUserAccessError(error, 'user_branch_access_save', canManageUsers);
        return;
      }
    }

    await logAudit('update', 'users', editing.id, {
      profile_updated: canManageUsers,
      branch_access_updated: canManageBranches,
      branch_ids: canManageBranches ? branchIds : undefined,
      password_changed: canManageUsers && !!newPassword,
    });
    show(t('saveSuccess'), 'success');
    setModalOpen(false);
    setNewPassword('');
    await reloadUsers();
  };

  const remove = async () => {
    if (!deleteId || !canManageUsers) return;
    const target = items.find((u) => u.id === deleteId);
    const { data, error } = await api.admin.deleteUser({ p_user_id: deleteId });
    if (error) { show(`${t('unknownErrorDeletingUser')}: ${error.message}`, 'error'); return; }
    const result = data as { success: boolean; error?: string; detail?: string } | null;
    if (!result?.success) {
      if (result?.error === 'PERMISSION_DENIED') show(t('noPermissionToDeleteUser'), 'error');
      else if (result?.error === 'LAST_ADMIN') show(t('lastAdminWarning'), 'error');
      else show(`${t('unknownErrorDeletingUser')}: ${result?.detail || 'unknown'}`, 'error');
      return;
    }
    await logAudit('delete', 'users', deleteId, { email: target?.email });
    show(t('deleteSuccess'), 'success');
    setDeleteId(null);
    await reloadUsers();
  };

  const roleOptions = (() => {
    const all = rolesList.length > 0 ? rolesList.filter((r) => r.is_active).map((r) => r.role) : Object.keys(ROLE_META);
    if (isPlatformAdmin) return all;
    return all.filter((role) => {
      if (role === 'super_admin') return false;
      const def = rolesList.find((item) => item.role === role);
      return !def || def.scope === 'global' || (!!def.branch_id && branches.some((branch) => branch.id === def.branch_id));
    });
  })();

  const columns: Column<AppUser>[] = [
    { key: 'username', header: t('username'), render: (u) => <span className="font-medium text-ui-text">{u.username || '-'}</span> },
    { key: 'email', header: t('email'), render: (u) => <span className="text-ui-muted">{u.email}</span> },
    { key: 'full_name', header: t('fullName'), render: (u) => u.full_name || '-' },
    { key: 'role', header: t('role'), render: (u) => (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-brand-100 text-brand-700 dark:bg-brand-900/30 dark:text-brand-400 capitalize">
        <Shield className="w-3 h-3" /> {roleMeta[u.role]?.[lang] || u.role}
      </span>
    )},
    { key: 'branch', header: t('branch'), render: (u) => <BranchBadge name={branches.find((b) => b.id === u.branch_id)?.name || '-'} /> },
    { key: 'is_active', header: t('status'), render: (u) => (
      <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${u.is_active ? 'bg-ui-success-soft text-ui-success' : 'bg-ui-page-alt text-ui-subtle dark:text-ui-subtle'}`}>
        {u.is_active ? t('active') : t('inactive')}
      </span>
    )},
    { key: 'created_at', header: t('date'), render: (u) => formatDate(u.created_at) },
    { key: 'actions', header: t('actions'), render: (u) => canOpenUserEditor ? (
      <div className="flex gap-1">
        <button onClick={() => void openEdit(u)} className="ui-icon-action ui-icon-action-info" title={t('edit')}><Edit2 className="w-4 h-4" /></button>
        {canManageUsers && <button onClick={() => setDeleteId(u.id)} className="ui-icon-action ui-icon-action-danger" title={t('deleteUser')}><Trash2 className="w-4 h-4" /></button>}
      </div>
    ) : <span className="text-ui-subtle">—</span> },
  ];

  const branchAccessPicker = (
    <div className="space-y-2">
      <p className="text-sm font-medium text-ui-muted">{isAr ? 'الفروع المسموح بها' : 'Allowed branches'}</p>
      <p className="text-xs text-ui-subtle">{isAr ? 'يمكن منح المستخدم أي فرع يظهر لك هنا؛ القائمة نفسها مقيدة بصلاحيات فروعك.' : 'You can grant any branch shown here; this list is already limited to your own branch access.'}</p>
      <div className="max-h-40 overflow-y-auto space-y-1 border border-ui-border rounded-lg p-2">
        {branches.map((branch) => (
          <label key={branch.id} className="flex items-center gap-2 cursor-pointer text-sm py-1">
            <input
              type="checkbox"
              checked={branchAccessIds.includes(branch.id)}
              onChange={(event) => setBranchAccessIds(event.target.checked
                ? [...new Set([...branchAccessIds, branch.id])]
                : branchAccessIds.filter((id) => id !== branch.id))}
              className="rounded"
            />
            <span>{branch.name}</span>
          </label>
        ))}
      </div>
    </div>
  );

  return (
    <DesignSurface testId="users-page">
      <DesignPageHeader title={t('users')} actions={
        canCreateUsers ? <Button size="sm" onClick={openAdd} data-testid="users-add"><Plus className="w-4 h-4" /> {t('addUser')}</Button> : undefined
      } />
      <DesignPanel testId="users-search-panel" className="ui-accent-system">
        <DesignSearch value={search} onChange={setSearch} placeholder={t('search')} label={t('search')} testId="users-search" />
      </DesignPanel>
      <DesignPanel testId="users-table-panel" className="ui-accent-system">
        <DataTable columns={columns} data={filtered} loading={loading} emptyMessage={t('noData')} />
        <DesignPagination loaded={items.length} total={total} hasMore={hasMore} loadingMore={loadingMore} onLoadMore={loadMore} />
      </DesignPanel>

      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title={t('edit')}>
        {editing && (
          <div className="space-y-4">
            <div className="bg-ui-page-alt rounded-lg p-3">
              <p className="text-sm text-ui-subtle">{t('email')}</p>
              <p className="font-medium text-ui-text">{editing.email}</p>
            </div>
            <Input disabled={!canManageUsers} label={t('fullName')} value={form.full_name} onChange={(e) => setForm({ ...form, full_name: e.target.value })} />
            <Input disabled={!canManageUsers} label={t('username')} value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} autoComplete="off" />
            <Select disabled={!canManageUsers} label={t('role')} value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              {roleOptions.map((role) => <option key={role} value={role}>{roleMeta[role]?.[lang] || role}</option>)}
            </Select>
            <Select disabled={!canManageUsers} label={t('branch')} value={form.branch_id} onChange={(e) => {
              const branchId = e.target.value;
              setForm({ ...form, branch_id: branchId });
              setBranchAccessIds((ids) => ensurePrimaryBranch(ids, branchId));
            }}>
              <option value="">--</option>
              {branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
            </Select>
            {canManageBranches && branchAccessPicker}
            <Select disabled={!canManageUsers} label={t('status')} value={form.is_active ? '1' : '0'} onChange={(e) => setForm({ ...form, is_active: e.target.value === '1' })}>
              <option value="1">{t('active')}</option>
              <option value="0">{t('inactive')}</option>
            </Select>
            {canManageUsers && <Input label={t('pinChangeHint')} type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder={t('leaveBlankToKeepPassword')} inputMode="numeric" maxLength={4} />}
            <div className="flex justify-end gap-2">
              <button onClick={() => setModalOpen(false)} className="px-4 py-2 rounded-lg bg-ui-page-alt text-ui-text text-sm font-medium">{t('cancel')}</button>
              <button onClick={() => void save()} className="px-4 py-2 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-sm font-medium">{t('save')}</button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={addModal} onClose={() => { if (!createInFlight.current) setAddModal(false); }} title={t('addUser')}>
        <div className="space-y-4">
          <Input label={t('fullName')} value={addForm.full_name} onChange={(e) => setAddForm({ ...addForm, full_name: e.target.value })} required />
          <Input label={t('username')} value={addForm.username} onChange={(e) => setAddForm({ ...addForm, username: e.target.value })} required autoComplete="off" placeholder={isAr ? 'اسم المستخدم' : 'username'} />
          <Input label={t('email')} type="email" value={addForm.email} onChange={(e) => setAddForm({ ...addForm, email: e.target.value })} required placeholder="email@example.com" />
          <Input label={t('pin')} type="password" value={addForm.password} onChange={(e) => setAddForm({ ...addForm, password: e.target.value.replace(/\D/g, '').slice(0, 4) })} required inputMode="numeric" maxLength={4} placeholder="1234" />
          <Select label={t('role')} disabled={addSaving || rolesLoading || branchesLoading} value={addForm.role} onChange={(e) => setAddForm({ ...addForm, role: e.target.value })}>
            <option value="">--</option>
            {createRoleOptions(addForm.branch_id).map((role) => <option key={role} value={role}>{roleMeta[role]?.[lang] || role}</option>)}
          </Select>
          <Select label={t('branch')} disabled={addSaving} value={addForm.branch_id} onChange={(e) => {
            const branchId = e.target.value;
            const role = createRoleOptions(branchId).includes(addForm.role) ? addForm.role : '';
            setAddForm({ ...addForm, branch_id: branchId, role });
            setBranchAccessIds((ids) => ensurePrimaryBranch(ids.filter((id) => id !== addForm.branch_id), branchId));
          }}>
            <option value="">--</option>
            {branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
          </Select>
          {canManageBranches && branchAccessPicker}
          <Select label={t('status')} value={addForm.is_active ? '1' : '0'} onChange={(e) => setAddForm({ ...addForm, is_active: e.target.value === '1' })}>
            <option value="1">{t('active')}</option>
            <option value="0">{t('inactive')}</option>
          </Select>
          <div className="flex justify-end gap-2">
            <button disabled={addSaving} onClick={() => setAddModal(false)} className="px-4 py-2 rounded-lg bg-ui-page-alt text-ui-text text-sm font-medium">{t('cancel')}</button>
            <button disabled={addSaving || !canCreateUsers || !createRoleOptions(addForm.branch_id).includes(addForm.role)} onClick={() => void createNewUser()} className="px-4 py-2 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-sm font-medium">{t('save')}</button>
          </div>
        </div>
      </Modal>

      <ConfirmDialog open={!!deleteId} onClose={() => setDeleteId(null)} onConfirm={remove} title={t('deleteUser')} message={t('confirmDeleteUser')} confirmLabel={t('delete')} cancelLabel={t('cancel')} />
    </DesignSurface>
  );
}