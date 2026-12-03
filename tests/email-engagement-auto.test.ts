import {beforeEach,describe,it,expect,vi} from 'vitest';
const mocks=vi.hoisted(()=>({row:null as Record<string,unknown>|null,error:null as {message:string}|null}));
vi.mock('@/lib/supabase/admin',()=>({createAdminClient:()=>({from:()=>{const q={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:mocks.row,error:mocks.error})};return q;}})}));
vi.mock('resend',()=>({Resend:class {emails={send:vi.fn()};}}));
vi.mock('@/lib/resend-audit',()=>({withResendAuditBcc:(x:unknown)=>x}));
import {replySyncFresh} from '../lib/email-engagement';
const now=Date.parse('2026-12-03T16:00:00Z');
const ago=(h:number)=>new Date(now-h*3600_000).toISOString();
beforeEach(()=>{mocks.row=null;mocks.error=null;});
describe('automatic follow-ups wait for a recent reply sync',()=>{
 it('allows sends after a passing run within 26 hours',async()=>{
  mocks.row={status:'pass',last_run_at:ago(1),summary:'76 accounts checked'};
  expect((await replySyncFresh(now)).fresh).toBe(true);
 });
 it('holds when the last run is older than 26 hours',async()=>{
  mocks.row={status:'pass',last_run_at:ago(27),summary:''};
  expect(await replySyncFresh(now)).toMatchObject({fresh:false});
 });
 it('holds when the last run failed',async()=>{
  mocks.row={status:'fail',last_run_at:ago(1),summary:'gws list failed'};
  expect((await replySyncFresh(now)).reason).toContain('failed');
 });
 it('holds when the job has never run or the status cannot be read',async()=>{
  expect((await replySyncFresh(now)).fresh).toBe(false);
  mocks.error={message:'permission denied'};
  expect((await replySyncFresh(now)).reason).toContain('unreadable');
 });
 it('holds on an unparseable timestamp',async()=>{
  mocks.row={status:'pass',last_run_at:'not a date',summary:''};
  expect((await replySyncFresh(now)).fresh).toBe(false);
 });
});
