import { useState } from 'react';
import { JobController } from '../../src/jobs/controller';
import { createProviders } from '../../src/providers';
import { Downloads } from './Downloads';
import TestTools from './TestTools';

const providers = createProviders();
const controller = new JobController(providers);
const initialLink = new URLSearchParams(location.search).get('link') ?? '';

export default function App() {
  const [tab, setTab] = useState<'downloads' | 'tools'>('downloads');
  const tabClass = (t: string) =>
    `rounded-lg px-3 py-1.5 text-sm font-medium ${tab === t ? 'bg-white shadow-sm dark:bg-slate-800' : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'}`;
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-5 px-4 py-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <img src="/icon/48.png" alt="" className="h-9 w-9" />
          <div>
            <h1 className="text-2xl font-bold tracking-tight">Get-Drive</h1>
            <p className="text-sm text-slate-500 dark:text-slate-400">Whole shared folders, full speed, resumable</p>
          </div>
        </div>
        <nav className="flex gap-1 rounded-xl bg-slate-200 p-1 dark:bg-slate-900">
          <button className={tabClass('downloads')} onClick={() => setTab('downloads')}>Downloads</button>
          <button className={tabClass('tools')} onClick={() => setTab('tools')} data-testid="tab-tools">Test tools</button>
        </nav>
      </header>
      {/* Keep both mounted so switching tabs never interrupts anything. */}
      <div hidden={tab !== 'downloads'}><Downloads controller={controller} providers={providers} initialLink={initialLink} /></div>
      <div hidden={tab !== 'tools'}><TestTools /></div>
    </div>
  );
}
