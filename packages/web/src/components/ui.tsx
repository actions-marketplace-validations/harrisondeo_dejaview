import { useEffect, useRef, useState, type ReactNode } from 'react';
import { icons } from '@dejaview/theme/icons';
import type { BuildStatus, BuildSummary } from '../types.ts';
import { plural } from '../format.ts';

export type IconName = keyof typeof icons;

export function Icon({ name }: { name: IconName }) {
  return <span className="sw-icon" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icons[name] }} />;
}

const STATUS_LABEL: Record<BuildStatus, string> = {
  uploading: 'Uploading', diffing: 'Comparing', passed: 'Passed', changes: 'To review',
  approved: 'Approved', rejected: 'Rejected', failed: 'Failed', superseded: 'Superseded',
};

export function StatusBadge({ status }: { status: BuildStatus }) {
  return (
    <span className={`sw-badge ${status}`}>
      <span className="sw-dot" />
      {STATUS_LABEL[status]}
    </span>
  );
}

export function BuildCountsText({ build }: { build: BuildSummary }) {
  const c = build.counts;
  const parts: string[] = [];
  if (c.pending) parts.push(`${plural(c.pending, 'change')} to review`);
  if (c.changed) parts.push(`${c.changed.toLocaleString()} changed`);
  if (c.new) parts.push(`${c.new.toLocaleString()} new`);
  if (c.removed) parts.push(`${c.removed.toLocaleString()} removed`);
  if (c.a11yPending) parts.push(`${plural(c.a11yPending, 'accessibility problem')} to review`);
  else if (c.a11yWarnings) parts.push(plural(c.a11yWarnings, 'accessibility warning'));
  if (c.errorsPending) parts.push(`${plural(c.errorsPending, 'story error')} to review`);
  else if (c.errorsWarnings) parts.push(plural(c.errorsWarnings, 'story error warning'));
  if (!parts.length) parts.push(`${plural(c.snapshots, 'snapshot')}, no changes`);
  return <span className="sw-muted">{parts.join(' · ')}</span>;
}

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return <div className="sw-loading" role="status"><span className="sw-spinner" />{label}</div>;
}

export function ErrorBox({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  return (
    <div className="sw-error" role="alert">
      <strong>Something went wrong.</strong> {error.message}
      {onRetry && <button className="sw-button" onClick={onRetry}>Try again</button>}
    </div>
  );
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="sw-empty">
      <div>
        <h2>{title}</h2>
        {children && <div className="sw-muted">{children}</div>}
      </div>
    </div>
  );
}

/** A modal confirm built on <dialog>. */
export function ConfirmDialog(props: {
  open: boolean; title: string; children: ReactNode; confirmLabel: string; tone?: 'approve' | 'reject';
  onConfirm(): void; onCancel(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (props.open && !d.open) d.showModal();
    if (!props.open && d.open) d.close();
  }, [props.open]);
  return (
    <dialog ref={ref} className="sw-dialog" onCancel={(e) => { e.preventDefault(); props.onCancel(); }}>
      <h2>{props.title}</h2>
      <div className="sw-muted">{props.children}</div>
      <div className="actions">
        <button className="sw-button" onClick={props.onCancel}>Cancel</button>
        <button className={`sw-button ${props.tone ?? 'approve'}`} onClick={props.onConfirm} autoFocus>{props.confirmLabel}</button>
      </div>
    </dialog>
  );
}

export function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return <button className="sw-button" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>;
}
