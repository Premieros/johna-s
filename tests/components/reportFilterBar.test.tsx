import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {ReportFilterBar,type ReportFilterBarProps} from '@/features/reporting/ReportFilterBar';
vi.mock('@/context/LanguageContext',()=>({useLanguage:()=>({lang:'en',t:(key:string)=>key})}));
vi.mock('@/lib/useHistoryAccess',()=>({useHistoryAccess:()=>({clampRange:(from:string,to:string)=>({from,to})})}));
afterEach(cleanup);
const props=():ReportFilterBarProps=>({reportType:'purchases',filters:{},onFilterChange:vi.fn(),showDate:true,period:'custom',onPeriodChange:vi.fn(),from:'2026-10-01',to:'2026-10-31',onFromChange:vi.fn(),onToChange:vi.fn(),showBranchFilter:false,branches:[],branchFilterValue:'',onBranchFilterChange:vi.fn(),filterOptions:()=>[{value:'raw',label:'Flour'}],filterLabel:dim=>dim,allLabel:()=> 'All',filterDimensions:['raw_material'],total:20,count:1,currency:'EGP',lang:'en'});
describe('visible useful report controls',()=>{
 it('shows the period and Run report while detailed controls start collapsed',()=>{
  const p=props(), run=vi.fn();render(<ReportFilterBar {...p} onRunReport={run}/>);
  const filters=screen.getByRole('button',{name:'Filters'});
  expect(filters).toHaveAttribute('aria-expanded','false');
  expect(screen.getByTestId('compact-report-summary')).toHaveTextContent('01/10/2026');
  expect(screen.getByTestId('compact-report-summary')).toHaveTextContent('31/10/2026');
  expect(screen.getByLabelText('from')).not.toBeVisible();expect(screen.getByLabelText('raw_material')).not.toBeVisible();
  fireEvent.change(screen.getByLabelText('filterByPeriod'),{target:{value:'last7'}});
  expect(p.onPeriodChange).toHaveBeenCalledWith('last7');
  fireEvent.click(filters);
  expect(filters).toHaveAttribute('aria-expanded','true');
  expect(screen.getByLabelText('from')).toBeVisible();expect(screen.getByLabelText('to')).toBeVisible();
  fireEvent.change(screen.getByLabelText('from'),{target:{value:'2026-09-01'}});expect(p.onFromChange).toHaveBeenCalledWith('2026-09-01');
  fireEvent.change(screen.getByLabelText('raw_material'),{target:{value:'raw'}});expect(p.onFilterChange).toHaveBeenCalledWith('raw_material','raw');
  fireEvent.click(filters);
  fireEvent.click(screen.getByRole('button',{name:'Run report'}));expect(run).toHaveBeenCalledOnce();
 });
 it('uses one as-of date for historical balances and explains current data without fake period controls',()=>{
  const p=props();const view=render(<ReportFilterBar {...p} asOfDate/>);
  expect(screen.queryByLabelText('from')).toBeNull();expect(screen.queryByTestId('report-context-filter')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Filters'}));expect(screen.getByLabelText('Through end of day')).toBeVisible();
  view.rerender(<ReportFilterBar {...p} showDate={false}/>);expect(screen.queryByLabelText('to')).toBeNull();expect(screen.getByText(/Current data/)).toBeVisible();
 });
 it('keeps the applied filter count apparent even when closed',()=>{
  render(<ReportFilterBar {...props()} filters={{raw_material:'raw'}}/>);
  expect(screen.getByRole('button',{name:'Filters (1)'})).toHaveAttribute('aria-expanded','false');
 });
 it('uses the same two-decimal total as the financial grid and shows zero explicitly',()=>{
  const p=props();const view=render(<ReportFilterBar {...p} total={181943.73}/>);
  expect(screen.getByText('181,943.73 EGP')).toBeVisible();
  view.rerender(<ReportFilterBar {...p} total={0}/>);
  expect(screen.getByText('0.00 EGP')).toBeVisible();
 });
 it('clears filters explicitly and shows when lookup options are loading',()=>{
  const clear=vi.fn();render(<ReportFilterBar {...props()} onClearFilters={clear} optionsLoading/>);
  fireEvent.click(screen.getByRole('button',{name:'Filters'}));expect(screen.getByLabelText('raw_material')).toBeDisabled();fireEvent.click(screen.getByRole('button',{name:'Clear filters'}));expect(clear).toHaveBeenCalledOnce();
 });
});
