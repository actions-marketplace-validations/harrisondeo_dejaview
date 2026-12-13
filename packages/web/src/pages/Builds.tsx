import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, useApi } from '../api.ts';
import { ProjectHeader } from '../components/ProjectHeader.tsx';
import { Shell } from '../components/Shell.tsx';
import { BuildCountsText, EmptyState, ErrorBox, Spinner, StatusBadge } from '../components/ui.tsx';
import { shortSha, timeAgo } from '../format.ts';
import type { BuildSummary, Project } from '../types.ts';

interface Page { builds: BuildSummary[]; nextBefore: number | null }

export function BuildsPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const project = useApi<{ project: Project }>(`/projects/${id}`);
  const [showSuperseded, setShowSuperseded] = useState(false);
  const filter = showSuperseded ? '' : '&superseded=false';
  const first = useApi<Page>(`/projects/${id}/builds?limit=30${filter}`);
  const [more, setMore] = useState<BuildSummary[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => { setMore([]); setNext(first.data?.nextBefore ?? null); }, [first.data]);

  const loadMore = async () => {
    if (next == null) return;
    setLoadingMore(true);
    try {
      const page = await api<Page>(`/projects/${id}/builds?limit=30&before=${next}${filter}`);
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
        <ProjectHeader id={id!} project={p} actions={(
          <div className="sw-seg" role="group" aria-label="Which builds">
            <button aria-pressed={!showSuperseded} onClick={() => setShowSuperseded(false)} title="Hide builds that a newer build of the same branch replaced before they were reviewed">Current</button>
            <button aria-pressed={showSuperseded} onClick={() => setShowSuperseded(true)} title="Also show superseded builds">All</button>
          </div>
        )} />
        {first.error ? <ErrorBox error={first.error} onRetry={first.reload} />
          : !first.data ? <Spinner />
          : !builds.length ? (
            <EmptyState title="No builds yet">Run <code>dejaview upload</code> from CI to create the first build.</EmptyState>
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
