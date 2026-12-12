import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, useApi } from '../api.ts';
import { Shell } from '../components/Shell.tsx';
import { BuildCountsText, EmptyState, ErrorBox, Spinner, StatusBadge } from '../components/ui.tsx';
import { shortSha, timeAgo } from '../format.ts';
import type { BuildSummary, CheckMode, Project } from '../types.ts';

interface Page { builds: BuildSummary[]; nextBefore: number | null }

const modes = (what: string): { mode: CheckMode; label: string; help: string }[] => [
  { mode: 'off', label: 'Off', help: `New ${what} are not shown.` },
  { mode: 'warn', label: 'Warn', help: `New ${what} are shown as warnings. Builds still pass.` },
  { mode: 'fail', label: 'Fail', help: `New ${what} need review, like visual changes. The check stays red until each one is accepted.` },
];

/** The checks besides screenshots, and what their settings say. */
const CHECKS = [
  { field: 'a11yMode', label: 'Accessibility checks', modes: modes('accessibility problems') },
  { field: 'errorsMode', label: 'Story errors', modes: modes('story errors') },
] as const;

/** The project's settings. Who can change them is the server's choice (SETTINGS_ACCESS). */
function Settings({ project, onSaved }: { project: Project; onSaved(p: Project): void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const save = async (field: 'a11yMode' | 'errorsMode', mode: CheckMode) => {
    if (mode === project[field]) return;
    setSaving(true);
    setError(null);
    try {
      onSaved((await api<{ project: Project }>(`/projects/${project.id}`, { method: 'PATCH', body: { [field]: mode } })).project);
    } catch (e) {
      setError(e as Error);
    } finally {
      setSaving(false);
    }
  };
  const who = !project.canEditSettings ? ` Only ${project.settingsAccess === 'admin' ? 'repository admins' : 'people with write access to the repository'} can change this.` : '';
  return (
    <section className="sw-settings" aria-label="Settings">
      {CHECKS.map((check) => (
        <div className="row" key={check.field}>
          <strong>{check.label}</strong>
          <div className="sw-seg" role="group" aria-label={check.label}>
            {check.modes.map((m) => (
              <button key={m.mode} aria-pressed={project[check.field] === m.mode} disabled={!project.canEditSettings || saving} onClick={() => void save(check.field, m.mode)}>{m.label}</button>
            ))}
          </div>
          <span className="sw-muted">{check.modes.find((m) => m.mode === project[check.field])?.help}{who} Applies to new builds.</span>
        </div>
      ))}
      {error && <ErrorBox error={error} />}
    </section>
  );
}

export function BuildsPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const project = useApi<{ project: Project }>(`/projects/${id}`);
  const first = useApi<Page>(`/projects/${id}/builds?limit=30`);
  const [more, setMore] = useState<BuildSummary[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => { setMore([]); setNext(first.data?.nextBefore ?? null); }, [first.data]);

  const loadMore = async () => {
    if (next == null) return;
    setLoadingMore(true);
    try {
      const page = await api<Page>(`/projects/${id}/builds?limit=30&before=${next}`);
      setMore((m) => [...m, ...page.builds]);
      setNext(page.nextBefore);
    } finally {
      setLoadingMore(false);
    }
  };

  const builds = [...(first.data?.builds ?? []), ...more];
  const p = project.data?.project;
  return (
    <Shell crumbs={[{ label: 'Projects', to: '/' }, { label: p?.name ?? '…' }]}>
      <main className="sw-page">
        <div className="sw-title-row">
          <h1 className="sw-title">{p?.name ?? 'Builds'}</h1>
          {p?.repo && <span className="sw-muted">{p.repo} · default branch {p.defaultBranch}</span>}
        </div>
        {p && <Settings project={p} onSaved={(updated) => project.setData((prev) => prev && { project: { ...prev.project, ...updated } })} />}
        {first.error ? <ErrorBox error={first.error} onRetry={first.reload} />
          : !first.data ? <Spinner />
          : !builds.length ? (
            <EmptyState title="No builds yet">Run <code>snapwise upload</code> from CI to create the first build.</EmptyState>
          ) : (
            <div className="sw-table-wrap">
              <table className="sw-table">
                <thead><tr><th>Build</th><th>Status</th><th>Branch</th><th>Commit</th><th>Result</th><th>Started</th></tr></thead>
                <tbody>
                  {builds.map((b) => (
                    <tr key={b.id} onClick={() => navigate(`/builds/${b.id}`)} className={b.status === 'changes' ? 'attention' : ''}>
                      <td><Link to={`/builds/${b.id}`} onClick={(e) => e.stopPropagation()}>#{b.number}</Link></td>
                      <td><StatusBadge status={b.status} /></td>
                      <td>
                        <span className="branch">{b.branch}</span>
                        {b.prNumber != null && <span className="sw-muted"> · PR #{b.prNumber}</span>}
                      </td>
                      <td><code>{shortSha(b.commitSha)}</code></td>
                      <td><BuildCountsText build={b} /></td>
                      <td className="sw-muted" title={new Date(b.createdAt).toLocaleString()}>{timeAgo(b.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {next != null && (
                <div className="sw-more"><button className="sw-button" onClick={loadMore} disabled={loadingMore}>{loadingMore ? 'Loading…' : 'Load older builds'}</button></div>
              )}
            </div>
          )}
      </main>
    </Shell>
  );
}
