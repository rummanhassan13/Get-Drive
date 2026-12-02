import { useState, type ReactNode } from 'react';
import { formatBytes } from '../lib/format';
import type { TreeNode } from '../lib/tree';

export function Card({ title, step, children, aside }: { title: string; step?: number; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          {step !== undefined && (
            <span className="grid h-6 w-6 place-items-center rounded-full bg-brand text-xs font-bold text-white">{step}</span>
          )}
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Button({ children, onClick, disabled, kind = 'primary', ...rest }: {
  children: ReactNode; onClick?: () => void; disabled?: boolean; kind?: 'primary' | 'secondary' | 'danger'; 'data-testid'?: string;
}) {
  const styles = {
    primary: 'bg-brand text-white hover:bg-blue-700',
    secondary: 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700',
    danger: 'bg-red-600 text-white hover:bg-red-700',
  }[kind];
  return (
    <button
      {...rest}
      onClick={onClick}
      disabled={disabled}
      className={`rounded-lg px-3.5 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${styles}`}
    >
      {children}
    </button>
  );
}

export function Status({ tone, children }: { tone: 'ok' | 'warn' | 'bad' | 'info'; children: ReactNode }) {
  const styles = {
    ok: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
    warn: 'bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200',
    bad: 'bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200',
    info: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200',
  }[tone];
  return <div className={`rounded-lg px-3 py-2 text-sm ${styles}`}>{children}</div>;
}

export function ProgressBar({ value, label }: { value: number; label?: string }) {
  return (
    <div>
      <div className="h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
        <div className="h-full rounded-full bg-brand transition-[width]" style={{ width: `${Math.min(100, Math.max(0, value * 100))}%` }} />
      </div>
      {label && <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">{label}</div>}
    </div>
  );
}

const sizeLabel = (n: TreeNode) => formatBytes(n.bytes) + (n.unknownSizes ? ` + ${n.unknownSizes} unknown` : '');

export function FolderTree({ root }: { root: TreeNode }) {
  return (
    <div className="max-h-96 overflow-auto rounded-lg border border-slate-200 p-2 text-sm dark:border-slate-800">
      <FolderRow node={root} depth={0} open />
    </div>
  );
}

function FolderRow({ node, depth, open: initiallyOpen = false }: { node: TreeNode; depth: number; open?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const sub = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div>
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 rounded px-1 py-0.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800"
        style={{ paddingLeft: depth * 16 + 4 }}
      >
        <span className="w-3 text-slate-400">{open ? '▾' : '▸'}</span>
        <span>📁</span>
        <span className="flex-1 truncate font-medium">{node.name}</span>
        <span className="shrink-0 tabular-nums text-slate-500 dark:text-slate-400">
          {node.fileCount} {node.fileCount === 1 ? 'file' : 'files'} · {sizeLabel(node)}
        </span>
      </button>
      {open && (
        <>
          {sub.map(c => <FolderRow key={c.path} node={c} depth={depth + 1} />)}
          {node.files.map(f => (
            <div key={f.remoteId + f.relPath} className="flex items-center gap-2 px-1 py-0.5" style={{ paddingLeft: (depth + 1) * 16 + 20 }}>
              <span>{f.kind === 'google-native' ? '📝' : '🎞️'}</span>
              <span className="flex-1 truncate">{f.relPath.split('/').pop()}</span>
              <span className="shrink-0 tabular-nums text-slate-500 dark:text-slate-400">
                {f.kind === 'google-native' ? 'Google Doc (skipped)' : formatBytes(f.size)}
              </span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
