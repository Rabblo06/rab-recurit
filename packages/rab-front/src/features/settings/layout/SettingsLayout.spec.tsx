import { useState } from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PageSlotsProvider } from '../../../shared/page-slots';
import SettingsLayout from './SettingsLayout';
import SettingsHeaderActions from './SettingsHeaderActions';
jest.mock('../../../shared/api', () => ({api: {get: jest.fn()}}));
jest.mock('../members/leadershipCapabilities', () => ({useLeadershipCapabilities: () => ({isLoading:false,canAdd:false})}));
function Page() {
 const [dirty, setDirty] = useState(false); const navigate = useNavigate();
 return <><SettingsHeaderActions><button disabled={!dirty} onClick={()=>setDirty(false)}>Save changes</button><button onClick={()=>setDirty(false)}>Cancel</button></SettingsHeaderActions><input aria-label="Draft" onChange={()=>setDirty(true)}/><button onClick={()=>navigate('/settings/experience')}>Experience route</button><button onClick={()=>navigate(-1)}>Back</button><button onClick={()=>navigate(1)}>Forward</button></>;
}
function mount(path:string) {
 const tabs=document.createElement('div'), title=document.createElement('div'), actions=document.createElement('div');
 const host=document.createElement('header'); host.append(tabs,title,actions); document.body.append(host);
 const qc=new QueryClient({defaultOptions:{queries:{retry:false}}});qc.setQueryData(['me'],{isPlatformAdmin:false,roles:['manager']});
 const view=render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={[path]}><PageSlotsProvider value={{tabs,title,actions,breadcrumbSuffix:null}}><Routes><Route element={<SettingsLayout/>}><Route path="/settings/*" element={<Page/>}/></Route></Routes></PageSlotsProvider></MemoryRouter></QueryClientProvider>);
 return {host,view};
}
afterEach(()=>document.querySelectorAll('header').forEach(el=>el.remove()));
it.each([['profile','User','Profile'],['experience','User','Experience'],['account','User','Accounts'],['account/emails','Accounts','Emails'],['my-workspace','Workspace','General'],['my-workspace/domains','Workspace','Subdomain'],['admin','Other','Admin panel']])('one shared header for %s', (route,parent,title)=>{
 const {host,view}=mount('/settings/'+route);
 expect(within(host).getByRole('heading',{level:1})).toHaveTextContent(title);
 expect(within(host).getByRole('navigation',{name:'Breadcrumb'})).toHaveTextContent(parent);
 expect(view.container.querySelector('header')).toBeNull();
 expect(screen.getAllByRole('button',{name:'Save changes'})).toHaveLength(1);
 expect(screen.getByRole('button',{name:'Save changes'})).toBeDisabled();
 fireEvent.change(screen.getByLabelText('Draft'),{target:{value:'new'}});
 expect(screen.getByRole('button',{name:'Save changes'})).toBeEnabled();
 fireEvent.click(screen.getByRole('button',{name:'Cancel'}));
 expect(screen.getByRole('button',{name:'Save changes'})).toBeDisabled();
});
it('header updates on navigation and back/forward without retaining actions',()=>{
 mount('/settings/profile'); fireEvent.click(screen.getByText('Experience route'));
 expect(screen.getByRole('heading',{level:1})).toHaveTextContent('Experience');
 fireEvent.click(screen.getByText('Back'));expect(screen.getByRole('heading',{level:1})).toHaveTextContent('Profile');
 fireEvent.click(screen.getByText('Forward'));expect(screen.getByRole('heading',{level:1})).toHaveTextContent('Experience');
 expect(screen.getAllByRole('button',{name:'Save changes'})).toHaveLength(1);
});
