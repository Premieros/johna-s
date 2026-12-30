import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const qa=vi.hoisted(()=>({read:vi.fn(),role:'owner',active:true,allow:true,branches:[{id:'qa-A',name:'QA A',organization_id:'qa-org'},{id:'qa-B',name:'QA B',organization_id:'qa-org'}]}));
vi.mock('@/api',()=>({accounting:{getBranchTreasuryFinalCloses:qa.read}}));
vi.mock('@/context/AuthContext',()=>({useAuth:()=>({user:{id:'qa-owner',role:qa.role,is_active:qa.active}})}));
vi.mock('@/context/LanguageContext',()=>({useLanguage:()=>({lang:'en'})}));
vi.mock('@/lib/permissions',()=>({useCan:()=>()=>qa.allow}));
vi.mock('@/hooks/useBranches',()=>({useBranches:()=>({branches:qa.branches})}));
vi.mock('@/context/SettingsContext',()=>({useSettings:()=>({branchSettingsMap:{'qa-A':{business_day_end:'03:00:00',business_day_mode:'fixed_time'}},effectiveSettings:()=>({currency:'EGP'})})}));
import { FiscalClosePreview, proposedMinor, periodBounds, savedPeriodEvidence } from '@/features/reporting/FiscalClosePreview';
const open=()=>{fireEvent.click(screen.getByRole('button',{name:'Preview fiscal close and new year'}));fireEvent.change(screen.getByLabelText('Year'),{target:{value:'2026'}});};
const read=()=>fireEvent.click(screen.getByRole('button',{name:'Read available saved closes'}));
const close={kind:'close',daily_close_id:'qa-original',business_date:'2026-12-31',cash_after_outflows:100.55,card:70.12};
beforeEach(()=>{qa.role='owner';qa.active=true;qa.allow=true;qa.read.mockReset().mockResolvedValue({data:{success:true,branch_id:'qa-A',rows:[]},error:null});});
describe('annual close proposal only',()=>{
 it('does not show to manager, inactive owner or owner without permissions',()=>{qa.role='manager';const v=render(<FiscalClosePreview branch="qa-A"/>);expect(screen.queryByTestId('annual-close-preview')).toBeNull();qa.role='owner';qa.active=false;v.rerender(<FiscalClosePreview branch="qa-A"/>);expect(screen.queryByTestId('annual-close-preview')).toBeNull();qa.active=true;qa.allow=false;v.rerender(<FiscalClosePreview branch="qa-A"/>);expect(screen.queryByTestId('annual-close-preview')).toBeNull();expect(qa.read).not.toHaveBeenCalled();});
 it('requires explicit read, shows unsaved exact date and blocks activation',async()=>{render(<FiscalClosePreview branch="qa-A"/>);expect(qa.read).not.toHaveBeenCalled();open();expect(qa.read).not.toHaveBeenCalled();expect(screen.getByText(/03:00:00/)).toBeTruthy();read();await screen.findByText(/No uniquely identified daily close/);expect(qa.read).toHaveBeenCalledTimes(1);expect(qa.read).toHaveBeenCalledWith({p_branch_id:'qa-A',p_limit:365});expect((screen.getByRole('button',{name:'Confirm close (unavailable)'}) as HTMLButtonElement).disabled).toBe(true);});
 it('shows exact original daily figures only, never presents them as verified openings',async()=>{qa.read.mockResolvedValue({data:{success:true,branch_id:'qa-A',rows:[{...close,business_date:'2026-12-30',cash_after_outflows:9999},close]},error:null});render(<FiscalClosePreview branch="qa-A"/>);open();read();await screen.findByText(/Last daily close in returned results/);expect(screen.getByText(/100.55 EGP/).textContent).toContain('70.12 EGP');expect(screen.queryByText(/9,999/)).toBeNull();const row=screen.getByRole('rowheader',{name:'Branch cash'}).closest('tr')!;expect(within(row).getByText('Unverified')).toBeTruthy();expect(within(row).getByText('Unavailable without verified original')).toBeTruthy();});
 it('unavailable or wrong branch never exposes source values',async()=>{qa.read.mockResolvedValue({data:{success:true,branch_id:'qa-B',rows:[close]},error:null});render(<FiscalClosePreview branch="qa-A"/>);open();read();await screen.findByText(/Authorized source unavailable/);expect(screen.queryByText(/100.55 EGP/)).toBeNull();});
 it('proposes keep/revise/zero, reason and evidence in memory only; unknown delta stays unknown',()=>{render(<FiscalClosePreview branch="qa-A"/>);open();const select=screen.getByLabelText('Branch cash choice');fireEvent.change(select,{target:{value:'keep'}});fireEvent.change(select,{target:{value:'revise'}});fireEvent.change(screen.getByLabelText('Branch cash proposal'),{target:{value:'80.25'}});fireEvent.change(screen.getByLabelText('Branch cash reason'),{target:{value:'synthetic count'}});fireEvent.change(screen.getByLabelText('Branch cash evidence'),{target:{value:'synthetic ref'}});const row=screen.getByRole('rowheader',{name:'Branch cash'}).closest('tr')!;expect(within(row).getByText('Unavailable without verified original')).toBeTruthy();expect((screen.getByLabelText('Branch cash proposal') as HTMLInputElement).value).toBe('80.25');fireEvent.change(select,{target:{value:'zero'}});expect(within(row).getByText('0.00 EGP')).toBeTruthy();expect((screen.getByLabelText('Branch cash reason') as HTMLInputElement).value).toBe('synthetic count');fireEvent.change(screen.getByLabelText('Supplier payables choice'),{target:{value:'zero'}});expect(within(screen.getByRole('rowheader',{name:'Supplier payables'}).closest('tr')!).getByText('Needs source details')).toBeTruthy();expect(qa.read).not.toHaveBeenCalled();});
 it('does not read an unlisted branch',()=>{render(<FiscalClosePreview branch="unlisted"/>);open();expect((screen.getByRole('button',{name:'Read available saved closes'}) as HTMLButtonElement).disabled).toBe(true);expect(qa.read).not.toHaveBeenCalled();});
 it('switches month/year using one explicit fetch and resets proposals, no second request',async()=>{
  qa.read.mockResolvedValue({data:{success:true,branch_id:'qa-A',rows:[close,{...close,daily_close_id:'nov',business_date:'2026-11-29',cash_after_outflows:42.10},{...close,daily_close_id:'oct',business_date:'2026-10-31',cash_after_outflows:31.25}]},error:null});
  render(<FiscalClosePreview branch="qa-A"/>);open();read();await screen.findByText(/Last daily close in returned results/);
  fireEvent.change(screen.getByLabelText('Branch cash choice'),{target:{value:'zero'}});
  fireEvent.change(screen.getByLabelText('Period type'),{target:{value:'month'}});fireEvent.change(screen.getByLabelText('Month'),{target:{value:'2026-11'}});
  expect(screen.getByText(/Last daily close in returned results/).textContent).toContain('2026-11-29');
  expect(screen.getByText(/42.10 EGP/)).toBeTruthy();expect(screen.getByText(/Displayed day is not period end/)).toBeTruthy();
  expect((screen.getByLabelText('Branch cash choice') as HTMLSelectElement).value).toBe('');
  fireEvent.change(screen.getByLabelText('Month'),{target:{value:'2026-10'}});expect(screen.getByText(/31.25 EGP/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Month'),{target:{value:'2026-09'}});expect(screen.getByText(/No uniquely identified daily close/)).toBeTruthy();
  expect((screen.getByRole('button',{name:'Available closes loaded'}) as HTMLButtonElement).disabled).toBe(true);expect(qa.read).toHaveBeenCalledTimes(1);
  expect((screen.getByRole('button',{name:'Confirm close (unavailable)'}) as HTMLButtonElement).disabled).toBe(true);
 });
 it('validates historical period selection, leap month and next period boundaries',()=>{
  expect(periodBounds('month','2024-02','2026-12')).toEqual({start:'2024-02-01',end:'2024-02-29',next:'2024-03'});
  expect(periodBounds('month','2026-12','2026-12')).toEqual({start:'2026-12-01',end:'2026-12-31',next:'2027-01'});
  expect(periodBounds('year','2026','2026-12')).toEqual({start:'2026-01-01',end:'2026-12-31',next:'2027'});
  expect(periodBounds('month','2027-01','2026-12')).toBeNull();expect(periodBounds('year','2027','2026-12')).toBeNull();expect(periodBounds('month','2026-13','2026-12')).toBeNull();
 });
 it('rejects ambiguous same-day snapshots and ignores transfer rows',()=>{
  const range={start:'2026-12-01',end:'2026-12-31'};
  const rows=[close,{...close,daily_close_id:'duplicate'},{...close,daily_close_id:null,kind:'transfer'}];
  const data={success:true,branch_id:'qa-A',rows} as unknown as Parameters<typeof savedPeriodEvidence>[0];
  expect(savedPeriodEvidence(data,'qa-A',range)).toBeNull();
  expect(savedPeriodEvidence(data,'qa-B',range)).toBeNull();
 });
 it('decimal parsing does not infer or round missing values',()=>{expect(proposedMinor('80.25')).toBe(8025);expect(proposedMinor('0')).toBe(0);expect(proposedMinor('-0.12')).toBe(-12);for(const v of ['', '1e4','1.234','abc'])expect(proposedMinor(v)).toBeNull();});
});
