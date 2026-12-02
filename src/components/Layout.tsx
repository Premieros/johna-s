import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity, AlertTriangle, ArrowLeft, ArrowDown, ArrowLeftRight, ArrowRight, ArrowUp, BarChart3, BadgeDollarSign, Boxes, BookOpenText, Building2, Calculator, ChefHat,
  ChevronDown, ClipboardCheck, FileSpreadsheet, FileText, FlaskConical,
  Globe, HandCoins, Headphones, Landmark, Layers, LayoutDashboard, LogOut, Menu, Moon, NotebookPen,
  Package, Receipt, Scale, ScrollText, Settings, ShoppingCart, SlidersHorizontal, Store, Sun,
  Tags, Timer, Trash2, Truck, UserCog, Users, Wallet, Warehouse, X,
} from 'lucide-react';
import { useLanguage } from '../context/LanguageContext';
import { useTheme } from '../context/ThemeContext';
import { useAuth } from '../context/AuthContext';
import { useCan, isAdminRole } from '../lib/permissions';
import { useBranchFilter } from '../lib/useBranchFilter';
import { useActiveBranchId } from '../lib/activeBranch';
import { useBranches } from '@/hooks/useBranches';
import { useActiveOrderCount } from '../features/pos/hooks/useActiveOrderCount';
import { Logo } from './Logo';
import { ApprovalInbox } from './ApprovalInbox';
import { APP_ROUTES } from '@/core/navigation/routes';
import { prefetchAppRoute } from '@/core/navigation/prefetch';
import { MENU_GROUPS, MENU_ITEMS, type MenuIcon, type MenuGroup } from '@/core/navigation/menu.config';
import { EMPTY_SIDEBAR_ORDER, moveSidebarEntry, readSidebarOrder, visibleSidebarOrder, writeSidebarOrder, type SidebarOrder } from '@/core/navigation/sidebarOrder';
import { CommandPalette, CommandPaletteTrigger } from './CommandPalette';
import { OfflineStatusIndicator } from './OfflineStatusIndicator';
import { PageUtilityControls } from './PageUtilityControls';
import { ReturnContextBanner } from '@/core/guard/ReturnContextBanner';

const ICONS: Record<MenuIcon, ReactNode> = {
  dashboard: <LayoutDashboard className="h-5 w-5" />,
  pos: <ShoppingCart className="h-5 w-5" />,
  products: <Package className="h-5 w-5" />,
  pricing: <BadgeDollarSign className="h-5 w-5" />,
  productModifiers: <SlidersHorizontal className="h-5 w-5" />,
  categories: <Tags className="h-5 w-5" />,
  components: <Layers className="h-5 w-5" />,
  rawMaterials: <FlaskConical className="h-5 w-5" />,
  recipes: <ChefHat className="h-5 w-5" />,
  inventory: <Boxes className="h-5 w-5" />,
  warehouses: <Warehouse className="h-5 w-5" />,
  transfers: <ArrowLeftRight className="h-5 w-5" />,
  inventoryLedger: <BookOpenText className="h-5 w-5" />,
  stockCounts: <ClipboardCheck className="h-5 w-5" />,
  inventoryBatches: <Layers className="h-5 w-5" />,
  stockValuation: <BadgeDollarSign className="h-5 w-5" />,
  lowStockAlerts: <AlertTriangle className="h-5 w-5" />,
  inventoryUnits: <Package className="h-5 w-5" />,
  wasteCenter: <Trash2 className="h-5 w-5" />,
  kitchenDisplay: <ChefHat className="h-5 w-5" />,
  kitchenStations: <SlidersHorizontal className="h-5 w-5" />,
  costingCenter: <Calculator className="h-5 w-5" />,
  branches: <Store className="h-5 w-5" />,
  purchases: <Truck className="h-5 w-5" />,
  customers: <Users className="h-5 w-5" />,
  suppliers: <Building2 className="h-5 w-5" />,
  expenses: <Receipt className="h-5 w-5" />,
  accounts: <Landmark className="h-5 w-5" />,
  payments: <HandCoins className="h-5 w-5" />,
  journal: <NotebookPen className="h-5 w-5" />,
  treasury: <Wallet className="h-5 w-5" />,
  reconciliation: <Scale className="h-5 w-5" />,
  financialReports: <FileSpreadsheet className="h-5 w-5" />,
  sales: <FileText className="h-5 w-5" />,
  shifts: <Timer className="h-5 w-5" />,
  reports: <BarChart3 className="h-5 w-5" />,
  users: <UserCog className="h-5 w-5" />,
  auditLog: <ScrollText className="h-5 w-5" />,
  settings: <Settings className="h-5 w-5" />,
  superAdmin: <SlidersHorizontal className="h-5 w-5 text-brand-500" />,
  importExport: <FileSpreadsheet className="h-5 w-5" />,
};

const DEFAULT_GROUP_IDS = Object.keys(MENU_GROUPS) as MenuGroup[];
const DEFAULT_LINK_IDS = Object.fromEntries(DEFAULT_GROUP_IDS.map((group) => [
  group,
  MENU_ITEMS.filter((item) => item.group === group).map((item) => item.id),
])) as Record<MenuGroup, string[]>;

function localSidebarStorage() {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; }
  catch { return undefined; }
}

function SidebarMoveControls({ id, label, index, length, ar, onMove }: {
  id: string;
  label: string;
  index: number;
  length: number;
  ar: boolean;
  onMove: (delta: -1 | 1, button: HTMLButtonElement) => void;
}) {
  return (
    <div className="flex shrink-0">
      {([-1, 1] as const).map((delta) => {
        const direction = delta < 0 ? 'up' : 'down';
        const blocked = index + delta < 0 || index + delta >= length;
        const description = ar ? `نقل ${label} ${delta < 0 ? 'لأعلى' : 'لأسفل'}` : `Move ${label} ${direction}`;
        const Arrow = delta < 0 ? ArrowUp : ArrowDown;
        return <button
          key={direction}
          type="button"
          data-testid={`sidebar-order-${id}-${direction}`}
          aria-label={description}
          title={description}
          aria-disabled={blocked}
          className={`grid h-11 w-11 place-items-center rounded-lg outline-ui-primary ${blocked ? 'text-ui-subtle opacity-50' : 'text-ui-text hover:bg-ui-page-alt'}`}
          onClick={(event) => { if (!blocked) onMove(delta, event.currentTarget); }}
        ><Arrow aria-hidden="true" className="h-4 w-4" /></button>;
      })}
    </div>
  );
}

export function Layout({ children }: { children: ReactNode }) {
  const { t, lang, setLang } = useLanguage();
  const { theme, toggleTheme } = useTheme();
  const { user, signOut } = useAuth();
  const can = useCan();
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);
  useEffect(() => {
    if (!mobileOpen || typeof window.matchMedia !== 'function') return;
    const mobile = window.matchMedia('(max-width: 1023px)');
    const pageStyle = document.documentElement.style;
    const previousOverflow = pageStyle.getPropertyValue('overflow-y');
    const previousPriority = pageStyle.getPropertyPriority('overflow-y');
    const restore = () => {
      if (previousOverflow) pageStyle.setProperty('overflow-y', previousOverflow, previousPriority);
      else pageStyle.removeProperty('overflow-y');
    };
    const syncScrollLock = () => {
      if (mobile.matches) pageStyle.setProperty('overflow-y', 'hidden');
      else restore();
    };
    syncScrollLock();
    mobile.addEventListener('change', syncScrollLock);
    return () => {
      mobile.removeEventListener('change', syncScrollLock);
      restore();
    };
  }, [mobileOpen]);
  const userId = user?.id ?? '';
  const [disclosure, setDisclosure] = useState<{ owner: string; groups: Set<MenuGroup> } | null>(null);
  const expandedGroups = disclosure?.owner === userId ? disclosure.groups : new Set<MenuGroup>();
  const [editor, setEditor] = useState<{ owner: string; order: SidebarOrder; editing: boolean; status: string } | null>(null);
  const storedOrder = useMemo(() => readSidebarOrder(localSidebarStorage(), userId), [userId]);
  const sidebarOrder = editor?.owner === userId ? editor.order : storedOrder;
  const editingOrder = editor?.owner === userId && editor.editing;
  const orderStatus = editor?.owner === userId ? editor.status : '';
  const pendingOrderFocus = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (pendingOrderFocus.current?.isConnected) pendingOrderFocus.current.focus({ preventScroll: true });
    pendingOrderFocus.current = null;
  }, [sidebarOrder]);
  const [desktopSidebarHidden, setDesktopSidebarHidden] = useState(() =>
    typeof window !== 'undefined' && window.localStorage.getItem('premier:desktop-sidebar-hidden') === '1',
  );
  const ar = lang === 'ar';
  const branchFilter = useBranchFilter();
  const isPosRoute = location.pathname === APP_ROUTES.pos || location.pathname.startsWith(`${APP_ROUTES.pos}/`);
  const activeOrderCount = useActiveOrderCount(branchFilter || user?.branch_id || '', !isPosRoute);

  const isAdmin = isAdminRole(user?.role);
  const canViewFloorPlan = can('floor_plan.view');
  const canOpenSettings = can('settings.manage');
  const { branches } = useBranches();
  const [, setActiveBranchId] = useActiveBranchId();
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const branchMenuRef = useRef<HTMLDivElement>(null);
  const canSelectBranch = branches.length > 1;
  const effectiveBranch = branchFilter ?? null;
  const activeBranch = branches.find((b) => b.id === effectiveBranch) ?? null;
  const branchLabel = activeBranch
    ? (lang === 'ar' ? activeBranch.name : activeBranch.name_en || activeBranch.name)
    : (ar ? 'اختر الفرع' : 'Select branch');
  const showBackButton = location.pathname !== APP_ROUTES.dashboard;
  const fullWidthContent = location.pathname === APP_ROUTES.dashboard;

  useEffect(() => {
    if (!branchMenuOpen) return;
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      if (branchMenuRef.current && !branchMenuRef.current.contains(e.target as Node)) {
        setBranchMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
    };
  }, [branchMenuOpen]);

  const visibleItems = useMemo(
    () => MENU_ITEMS.filter((item) =>
      (!item.permission || can(item.permission)) &&
      (!item.permissionsAny || item.permissionsAny.some((permission) => can(permission))) &&
      (!item.permissionsAll || item.permissionsAll.every((permission) => can(permission))) &&
      (!item.hideWhenAllowed || !can(item.hideWhenAllowed)) &&
      (!item.superAdminOnly || user?.role === 'super_admin') &&
      (!item.ownerOnly || isAdmin),
    ),
    [can, user?.role, isAdmin],
  );
  const grouped = useMemo(() => visibleItems.reduce<Record<MenuGroup, typeof visibleItems>>((acc, item) => {
    (acc[item.group] ??= []).push(item);
    return acc;
  }, {} as Record<MenuGroup, typeof visibleItems>), [visibleItems]);

  const visibleGroupIds = DEFAULT_GROUP_IDS.filter((group) => grouped[group]?.length);
  const displayedGroups = visibleSidebarOrder(DEFAULT_GROUP_IDS, sidebarOrder.groups, visibleGroupIds) as MenuGroup[];
  const moveOrder = (id: string, delta: -1 | 1, button: HTMLButtonElement, label: string, group?: MenuGroup) => {
    if (!userId || !editingOrder) return;
    const defaults = group ? DEFAULT_LINK_IDS[group] : DEFAULT_GROUP_IDS;
    const saved = group ? sidebarOrder.links[group] ?? [] : sidebarOrder.groups;
    const visible = group ? grouped[group].map((item) => item.id) : visibleGroupIds;
    const moved = moveSidebarEntry(defaults, saved, visible, id, delta);
    if (!moved) return;
    const order = group ? { ...sidebarOrder, links: { ...sidebarOrder.links, [group]: moved } } : { ...sidebarOrder, groups: moved };
    const position = visibleSidebarOrder(defaults, moved, visible).indexOf(id) + 1;
    const savedToBrowser = writeSidebarOrder(localSidebarStorage(), userId, order);
    pendingOrderFocus.current = button;
    setEditor({ owner: userId, order, editing: true, status: savedToBrowser
      ? (ar ? `تم نقل ${label} إلى الموضع ${position} من ${visible.length}` : `${label} moved to position ${position} of ${visible.length}`)
      : (ar ? 'الترتيب مؤقت: تعذر حفظه في هذا المتصفح' : 'Temporary order: it could not be saved in this browser') });
  };

  const activeMenuItem = useMemo(() => {
    const decoded = (path: string) => { try { return decodeURIComponent(path); } catch { return path; } };
    const pathname = decoded(location.pathname);
    return [...visibleItems]
      .filter((item) => pathname === decoded(item.route) || pathname.startsWith(`${decoded(item.route)}/`))
      .sort((a, b) => b.route.length - a.route.length)[0];
  }, [location.pathname, visibleItems]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem('premier:desktop-sidebar-hidden', desktopSidebarHidden ? '1' : '0');
  }, [desktopSidebarHidden]);

  const mobilePrimaryItems = useMemo(() => {
    const priority = ['dashboard', 'pos', 'floor-plan', 'inventory', 'sales'];
    const picked = priority
      .map((id) => visibleItems.find((item) => item.id === id))
      .filter((item): item is (typeof visibleItems)[number] => !!item);

    if (picked.length < 4) {
      for (const item of visibleItems) {
        if (picked.some((candidate) => candidate.id === item.id)) continue;
        picked.push(item);
        if (picked.length >= 4) break;
      }
    }

    return picked.slice(0, 4);
  }, [visibleItems]);

  const mobilePrimaryRouteActive = mobilePrimaryItems.some((item) =>
    location.pathname === item.route || location.pathname.startsWith(`${item.route}/`),
  );

  return (
    <div dir={ar ? 'rtl' : 'ltr'} className="min-h-screen bg-ui-page text-ui-text overflow-x-hidden" data-testid="app-shell">
      <header data-testid="app-header" className={`fixed top-0 start-0 end-0 z-[60] flex h-[64px] items-center justify-between gap-3 liquid-glass-header px-4 shadow-ui-sm transition-all duration-200 sm:px-6 ${desktopSidebarHidden ? 'lg:start-0' : 'lg:start-[260px]'}`}>
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          <button data-testid="sidebar-open" type="button" onClick={() => setMobileOpen(true)} className="rounded-lg p-2 text-ui-muted hover:bg-ui-page-alt lg:hidden" aria-label={ar ? 'فتح القائمة' : 'Open sidebar'}>
            <Menu className="h-5 w-5" />
          </button>
          {desktopSidebarHidden && (
            <button
              data-testid="desktop-sidebar-toggle"
              type="button"
              onClick={() => setDesktopSidebarHidden(false)}
              className="hidden h-9 w-9 items-center justify-center rounded-xl border border-ui-border bg-ui-surface text-ui-muted shadow-ui-xs transition hover:bg-ui-page-alt hover:text-ui-text lg:inline-flex"
              aria-label={ar ? 'إظهار القائمة الجانبية' : 'Show sidebar'}
              title={ar ? 'إظهار القائمة الجانبية' : 'Show sidebar'}
            >
              <Menu className="h-4.5 w-4.5" />
            </button>
          )}
          {showBackButton && (
            <button
              data-testid="header-back-button"
              type="button"
              onClick={() => {
                if (window.history.length > 1) navigate(-1);
                else navigate(APP_ROUTES.dashboard);
              }}
              className="flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-ui-border bg-ui-surface px-2.5 text-xs font-black text-ui-text shadow-ui-xs transition hover:bg-ui-page-alt active:scale-95 sm:px-3"
              aria-label={ar ? 'رجوع' : 'Back'}
              title={ar ? 'رجوع' : 'Back'}
            >
              {ar ? <ArrowRight className="h-4 w-4" /> : <ArrowLeft className="h-4 w-4" />}
              <span className="hidden sm:inline">{ar ? 'رجوع' : 'Back'}</span>
            </button>
          )}
          <CommandPaletteTrigger />
        </div>

        <div className="relative flex items-center gap-1.5 sm:gap-2" ref={branchMenuRef}>
          <div className="relative">
            <button
              data-testid="branch-indicator"
              type="button"
              onClick={canSelectBranch ? () => setBranchMenuOpen((v) => !v) : undefined}
              aria-expanded={canSelectBranch ? branchMenuOpen : undefined}
              aria-label={ar ? 'الفرع النشط' : 'Active branch'}
              className={`flex items-center gap-2 rounded-xl border border-ui-border px-3 py-1.5 text-xs font-semibold text-ui-text transition-colors ${canSelectBranch ? 'hover:bg-ui-page-alt' : 'cursor-default'}`}
            >
              <Building2 className="h-4 w-4 shrink-0 text-ui-primary" />
              <span className="max-w-[140px] truncate">{branchLabel}</span>
              {canSelectBranch && <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-ui-muted transition-transform duration-150 ${branchMenuOpen ? 'rotate-180' : ''}`} />}
            </button>
            {canSelectBranch && branchMenuOpen && (
              <div data-testid="branch-menu" className="absolute end-0 top-full z-50 mt-2 w-56 overflow-hidden rounded-xl border border-ui-border bg-ui-surface py-1 shadow-ui-lg animate-slide-down">
                {branches.map((b) => (
                  <button key={b.id} data-testid={`branch-option-${b.id}`} type="button" onClick={() => { setActiveBranchId(b.id); setBranchMenuOpen(false); }} className={`flex w-full items-center gap-2 px-3 py-2 text-sm transition-colors ${effectiveBranch === b.id ? 'bg-ui-primary-soft font-bold text-ui-primary' : 'text-ui-muted hover:bg-ui-page-alt'}`}>
                    <span className="truncate">{lang === 'ar' ? b.name : (b.name_en || b.name)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="hidden sm:flex"><OfflineStatusIndicator /></div>
          <ApprovalInbox ar={ar} />
          {canViewFloorPlan && (
            <button data-testid="active-orders-button" type="button" onPointerEnter={() => prefetchAppRoute(APP_ROUTES.floorPlan)} onFocus={() => prefetchAppRoute(APP_ROUTES.floorPlan)} onTouchStart={() => prefetchAppRoute(APP_ROUTES.floorPlan)} onClick={() => navigate(APP_ROUTES.floorPlan)} className="relative rounded-xl p-2 text-ui-muted transition-colors hover:bg-ui-page-alt hover:text-ui-text" aria-label={ar ? 'الطلبات النشطة' : 'Active orders'}>
              <Activity className="h-5 w-5" />
              {activeOrderCount > 0 && <span data-testid="active-orders-count" className="absolute -end-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-ui-danger px-1 text-[9px] font-bold text-ui-primary-fg">{activeOrderCount}</span>}
            </button>
          )}
          <div className="hidden h-6 w-px bg-ui-border sm:block" />
          <button
            data-testid="user-menu-button"
            type="button"
            onPointerEnter={canOpenSettings ? () => prefetchAppRoute(APP_ROUTES.settings) : undefined}
            onFocus={canOpenSettings ? () => prefetchAppRoute(APP_ROUTES.settings) : undefined}
            onTouchStart={canOpenSettings ? () => prefetchAppRoute(APP_ROUTES.settings) : undefined}
            onClick={canOpenSettings ? () => navigate(APP_ROUTES.settings) : undefined}
            disabled={!canOpenSettings}
            aria-label={canOpenSettings ? (ar ? 'فتح الإعدادات' : 'Open settings') : (ar ? 'هوية المستخدم' : 'User identity')}
            title={canOpenSettings ? (ar ? 'الإعدادات' : 'Settings') : undefined}
            className={`flex items-center gap-2.5 rounded-xl p-1.5 pe-2 transition-colors ${canOpenSettings ? 'hover:bg-ui-page-alt' : 'cursor-default'}`}
          >
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-ui-primary-soft text-xs font-bold text-ui-primary">{(user?.full_name || user?.email || 'A').slice(0, 1).toUpperCase()}</div>
            <div className="hidden text-start sm:block">
              <p className="text-sm font-semibold leading-tight text-ui-text">{user?.full_name || user?.email || (ar ? 'مدير النظام' : 'System Admin')}</p>
              <p className="text-[10px] leading-tight text-ui-subtle">{user?.role || 'admin'}</p>
            </div>
          </button>
          <button data-testid="language-toggle" type="button" onClick={() => setLang(ar ? 'en' : 'ar')} className="hidden items-center gap-1.5 rounded-xl border border-ui-border px-2.5 py-1.5 text-xs font-semibold text-ui-muted transition-colors hover:bg-ui-page-alt sm:flex">
            <Globe className="h-3.5 w-3.5" /><span className="hidden md:inline">{ar ? 'العربية' : 'English'}</span>
          </button>
          <button data-testid="theme-toggle" type="button" onClick={toggleTheme} className="rounded-xl p-2 text-ui-muted transition-colors hover:bg-ui-page-alt hover:text-ui-text" aria-label={ar ? 'تغيير المظهر' : 'Toggle theme'}>
            {theme === 'light' ? <Moon className="h-4.5 w-4.5" /> : <Sun className="h-4.5 w-4.5" />}
          </button>
          <button data-testid="sign-out-button" type="button" onClick={() => void signOut()} className="rounded-xl p-2 text-ui-subtle transition-colors hover:bg-ui-danger-soft hover:text-ui-danger" aria-label={ar ? 'تسجيل الخروج' : 'Sign out'}>
            <LogOut className="h-4.5 w-4.5" />
          </button>
        </div>
      </header>

      <aside data-testid="app-sidebar" className={`fixed inset-y-0 start-0 z-[70] flex w-[260px] flex-col overflow-hidden liquid-glass lg:z-50 border-e border-ui-border shadow-ui-md transition-transform duration-200 ease-[var(--ui-ease)] ${mobileOpen ? 'translate-x-0' : ar ? 'translate-x-full' : '-translate-x-full'} ${desktopSidebarHidden ? (ar ? 'lg:translate-x-full' : 'lg:-translate-x-full') : 'lg:translate-x-0'} ${mobileOpen ? 'pointer-events-auto' : 'pointer-events-none'} ${desktopSidebarHidden ? 'lg:pointer-events-none' : 'lg:pointer-events-auto'}`}>
        <div className="flex h-14 shrink-0 items-center justify-between border-b border-ui-border px-5">
          <Logo variant="horizontal" size={28} tone="auto" showTagline={false} />
          <button data-testid="sidebar-close" type="button" onClick={() => setMobileOpen(false)} className="rounded-lg p-2 text-ui-muted hover:bg-ui-page-alt lg:hidden" aria-label={ar ? 'إغلاق القائمة' : 'Close sidebar'}><X className="h-5 w-5" /></button>
          <button
            data-testid="desktop-sidebar-hide"
            type="button"
            onClick={() => setDesktopSidebarHidden(true)}
            className="hidden h-8 w-8 items-center justify-center rounded-lg text-ui-muted transition hover:bg-ui-page-alt hover:text-ui-text lg:inline-flex"
            aria-label={ar ? 'إخفاء القائمة الجانبية' : 'Hide sidebar'}
            title={ar ? 'إخفاء القائمة الجانبية' : 'Hide sidebar'}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <nav data-testid="app-navigation" className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-y-contain px-3 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <button
            data-testid="sidebar-open-customer-support"
            type="button"
            onClick={() => {
              const root = document.querySelector<HTMLElement>('[data-support-ai-root]');
              const toggle = root?.shadowRoot?.querySelector<HTMLButtonElement>('.toggle');
              setMobileOpen(false);
              // The sidebar item opens and closes the SAME chat panel.
              toggle?.click();
            }}
            className="mb-3 flex min-h-11 w-full items-center gap-3 rounded-xl border border-ui-border bg-ui-page-alt px-3 py-2 text-start text-sm font-bold text-ui-text transition hover:bg-ui-primary-soft hover:text-ui-primary"
          >
            <Headphones className="h-5 w-5 shrink-0 text-ui-primary" />
            <span>{ar ? 'خدمة العملاء' : 'Customer Support'}</span>
          </button>
          <section data-testid="mobile-sidebar-controls" className="mb-4 grid gap-3 rounded-2xl border border-ui-border bg-ui-surface/80 p-3 lg:hidden">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-ui-primary-soft text-sm font-black text-ui-primary">
                {(user?.full_name || user?.email || 'A').slice(0, 1).toUpperCase()}
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-bold text-ui-text">
                  {user?.full_name || user?.email || (ar ? 'مستخدم النظام' : 'System user')}
                </p>
                <p className="truncate text-xs text-ui-subtle">{user?.role || 'user'}</p>
              </div>
            </div>

            <label className="grid gap-1">
              <span className="text-[11px] font-bold text-ui-subtle">
                {ar ? 'الفرع النشط' : 'Active branch'}
              </span>
              <select
                data-testid="mobile-branch-select"
                value={effectiveBranch || ''}
                onChange={(event) => {
                  if (event.target.value) setActiveBranchId(event.target.value);
                }}
                disabled={branches.length === 0 || !canSelectBranch}
                className="min-h-11 w-full rounded-xl border border-ui-border bg-ui-page px-3 text-sm font-semibold text-ui-text outline-none focus:border-ui-primary disabled:cursor-default disabled:opacity-70"
              >
                {!effectiveBranch && <option value="">{ar ? 'اختر الفرع' : 'Select branch'}</option>}
                {branches.map((branch) => (
                  <option key={branch.id} value={branch.id}>
                    {lang === 'ar' ? branch.name : (branch.name_en || branch.name)}
                  </option>
                ))}
              </select>
            </label>

            <div className="grid grid-cols-3 gap-2">
              <button
                data-testid="mobile-language-toggle"
                type="button"
                onClick={() => setLang(ar ? 'en' : 'ar')}
                className="flex min-h-11 items-center justify-center gap-1.5 rounded-xl border border-ui-border bg-ui-page text-xs font-bold text-ui-muted"
              >
                <Globe className="h-4 w-4" />
                <span>{ar ? 'EN' : 'AR'}</span>
              </button>
              <button
                data-testid="mobile-theme-toggle"
                type="button"
                onClick={toggleTheme}
                className="flex min-h-11 items-center justify-center gap-1.5 rounded-xl border border-ui-border bg-ui-page text-xs font-bold text-ui-muted"
              >
                {theme === 'light' ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
                <span>{ar ? 'المظهر' : 'Theme'}</span>
              </button>
              <button
                data-testid="mobile-sign-out"
                type="button"
                onClick={() => void signOut()}
                className="flex min-h-11 items-center justify-center gap-1.5 rounded-xl border border-ui-danger/30 bg-ui-danger-soft text-xs font-bold text-ui-danger"
              >
                <LogOut className="h-4 w-4" />
                <span>{ar ? 'خروج' : 'Exit'}</span>
              </button>
            </div>

            {canOpenSettings && (
              <button
                type="button"
                onClick={() => {
                  setMobileOpen(false);
                  navigate(APP_ROUTES.settings);
                }}
                className="flex min-h-11 items-center justify-center gap-2 rounded-xl bg-ui-primary-soft px-3 text-sm font-bold text-ui-primary"
              >
                <Settings className="h-4 w-4" />
                {ar ? 'إعدادات الحساب والنظام' : 'Account & system settings'}
              </button>
            )}
          </section>

          <div className="mb-2 flex flex-wrap items-center justify-between gap-1 px-2 text-xs font-semibold text-ui-muted">
            <span>{ar ? 'أقسام النظام' : 'System sections'}</span>
            {!!userId && <button
              type="button"
              data-testid="sidebar-order-edit"
              aria-pressed={editingOrder}
              className="min-h-11 rounded-lg px-2 text-ui-primary hover:bg-ui-primary-soft"
              onClick={() => setEditor({ owner: userId, order: sidebarOrder, editing: !editingOrder, status: '' })}
            >{ar ? (editingOrder ? 'تم' : 'ترتيب القائمة') : (editingOrder ? 'Done' : 'Reorder menu')}</button>}
          </div>
          {editingOrder && <div className="mb-2 rounded-lg border border-ui-border px-2 py-1 text-xs text-ui-muted">
            <p>{ar ? 'افتح القسم لترتيب شاشاته. يُحفظ ترتيب حسابك على هذا المتصفح.' : 'Open a group to reorder its screens. Your account order is saved in this browser.'}</p>
            <button
              type="button"
              data-testid="sidebar-order-reset"
              className="min-h-11 rounded-lg px-1 text-ui-primary hover:underline"
              onClick={() => {
                const saved = writeSidebarOrder(localSidebarStorage(), userId, null);
                setEditor({ owner: userId, order: EMPTY_SIDEBAR_ORDER, editing: true, status: saved
                  ? (ar ? 'تمت استعادة الترتيب الافتراضي' : 'Default order restored')
                  : (ar ? 'الترتيب الافتراضي مؤقت: تعذر حفظه في هذا المتصفح' : 'Temporary default order: it could not be saved in this browser') });
              }}
            >{ar ? 'استعادة الترتيب الافتراضي' : 'Restore default order'}</button>
          </div>}
          <span className="sr-only" role="status">{orderStatus}</span>
          {displayedGroups.map((group, groupIndex) => {
            const items = grouped[group] ?? [];
            const expanded = expandedGroups.has(group);
            const active = activeMenuItem?.group === group;
            const groupLabel = MENU_GROUPS[group][ar ? 'ar' : 'en'];
            const itemsById = new Map(items.map((item) => [item.id, item]));
            const itemIds = visibleSidebarOrder(DEFAULT_LINK_IDS[group], sidebarOrder.links[group] ?? [], items.map((item) => item.id));
            return (
              <section key={group} data-testid={`nav-group-${group}`} className="mb-1">
                <div className="flex items-center">
                  <button
                    type="button"
                    data-testid={`nav-group-entry-${group}`}
                    aria-expanded={expanded}
                    aria-controls={`nav-group-pages-${group}`}
                    onClick={() => setDisclosure((current) => {
                      const groups = new Set(current?.owner === userId ? current.groups : []);
                      if (groups.has(group)) groups.delete(group);
                      else groups.add(group);
                      return { owner: userId, groups };
                    })}
                    className={`flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-xl px-3 text-start text-sm font-bold transition-colors ${active ? 'bg-ui-primary text-ui-primary-fg shadow-ui-sm' : 'text-ui-muted hover:bg-ui-primary-soft hover:text-ui-primary'}`}
                  >
                    {ICONS[MENU_ITEMS.find((item) => item.group === group)?.icon ?? 'dashboard']}
                    <span className="flex-1">{groupLabel}</span>
                    <ChevronDown aria-hidden="true" className={`h-4 w-4 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} />
                  </button>
                  {editingOrder && <SidebarMoveControls id={`group-${group}`} label={groupLabel} index={groupIndex} length={displayedGroups.length} ar={ar} onMove={(delta, button) => moveOrder(group, delta, button, groupLabel)} />}
                </div>
                <ul id={`nav-group-pages-${group}`} data-testid={`nav-group-pages-${group}`} hidden={!expanded} className="mt-1 space-y-0.5 ps-3">
                  {itemIds.map((itemId, itemIndex) => {
                    const item = itemsById.get(itemId);
                    if (!item) return null;
                    const selected = activeMenuItem?.id === item.id;
                    const label = item.label ? item.label[ar ? 'ar' : 'en'] : t(item.labelKey);
                    return (
                      <li key={item.id} className="flex items-center">
                        <Link
                          data-testid={`sidebar-nav-item-${item.id}`}
                          to={item.route}
                          onPointerEnter={() => prefetchAppRoute(item.route)}
                          onFocus={() => prefetchAppRoute(item.route)}
                          onClick={() => setMobileOpen(false)}
                          aria-current={selected ? 'page' : undefined}
                          className={`flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${selected ? 'bg-ui-primary-soft text-ui-primary' : 'text-ui-muted hover:bg-ui-page-alt hover:text-ui-text'}`}
                        >
                          <span className="min-w-0 flex-1">{label}</span>
                        </Link>
                        {editingOrder && <SidebarMoveControls id={`link-${item.id}`} label={label} index={itemIndex} length={itemIds.length} ar={ar} onMove={(delta, button) => moveOrder(item.id, delta, button, label, group)} />}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </nav>
      </aside>

      {mobileOpen && <button data-testid="mobile-sidebar-backdrop" type="button" className="fixed inset-0 z-[65] touch-none bg-ui-text/20 backdrop-blur-sm lg:hidden" onClick={() => setMobileOpen(false)} aria-label={ar ? 'إغلاق' : 'Close'} />}

      <div data-testid="app-content-shell" className={`min-h-screen pt-[64px] transition-all duration-200 ${desktopSidebarHidden ? 'lg:ms-0' : 'lg:ms-[260px]'}`}>
        <ReturnContextBanner />
        <main data-testid="app-main" className="min-h-[calc(100vh-64px)] bg-ui-page p-3 sm:p-4 lg:p-5">
          <div
            data-testid="design-content-surface"
            className={`min-h-[calc(100vh-64px)] w-full min-w-0 space-y-3 ${fullWidthContent ? 'max-w-none' : 'mx-auto max-w-[1600px]'}`}
          >
            {children}
          </div>
        </main>
      </div>

      <nav
        data-testid="mobile-bottom-nav"
        className="fixed bottom-0 start-0 end-0 z-[55] grid grid-flow-col auto-cols-fr border-t border-ui-border bg-ui-surface/95 px-1 pt-1 shadow-[0_-8px_28px_rgba(0,0,0,0.08)] backdrop-blur-xl md:hidden"
        aria-label={ar ? 'التنقل السريع' : 'Quick navigation'}
      >
        {mobilePrimaryItems.map((item) => (
          <NavLink
            key={item.id}
            to={item.route}
            data-testid={`mobile-nav-${item.id}`}
            onPointerEnter={() => prefetchAppRoute(item.route)}
            onFocus={() => prefetchAppRoute(item.route)}
            onTouchStart={() => prefetchAppRoute(item.route)}
            className={({ isActive }) =>
              `flex min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl px-1 py-1.5 text-[10px] font-bold transition ${
                isActive
                  ? 'bg-ui-primary-soft text-ui-primary'
                  : 'text-ui-subtle active:bg-ui-page-alt'
              }`
            }
          >
            <span className="flex h-6 items-center justify-center">{ICONS[item.icon]}</span>
            <span className="w-full truncate text-center">
              {item.label ? item.label[ar ? 'ar' : 'en'] : item.labelKey ? t(item.labelKey) : item.id}
            </span>
          </NavLink>
        ))}
        <button
          data-testid="mobile-bottom-more"
          type="button"
          onClick={() => setMobileOpen(true)}
          className={`flex min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl px-1 py-1.5 text-[10px] font-bold transition ${
            mobilePrimaryRouteActive ? 'text-ui-subtle' : 'bg-ui-primary-soft text-ui-primary'
          }`}
          aria-label={ar ? 'المزيد' : 'More'}
        >
          <span className="flex h-6 items-center justify-center"><Menu className="h-5 w-5" /></span>
          <span>{ar ? 'المزيد' : 'More'}</span>
        </button>
      </nav>

      <PageUtilityControls />
      <CommandPalette />
    </div>
  );
}
