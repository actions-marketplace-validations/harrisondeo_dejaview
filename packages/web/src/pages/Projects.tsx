import { Link } from 'react-router';
import { useApi } from '../api.ts';
import { Shell } from '../components/Shell.tsx';
import { BuildCountsText, EmptyState, ErrorBox, Spinner, StatusBadge } from '../components/ui.tsx';
import { timeAgo } from '../format.ts';
import type { Project } from '../types.ts';

export function ProjectsPage() {
  const res = useApi<{ projects: Project[] }>('/projects');
  return (
    <Shell crumbs={[{ label: 'Projects' }]}>
      <main className="sw-page">
        <h1 className="sw-title">Projects</h1>
        {res.error ? <ErrorBox error={res.error} onRetry={res.reload} />
          : !res.data ? <Spinner />
          : !res.data.projects.length ? (
            <EmptyState title="No projects yet">
              Create one with <code>snapwise-server create-project</code>, or ask for access to the repository.
            </EmptyState>
          ) : (
            <div className="sw-cards">
              {res.data.projects.map((p) => (
                <Link key={p.id} to={`/projects/${p.id}`} className="sw-card">
                  <div className="row">
                    <strong>{p.name}</strong>
                    {p.latestBuild && <StatusBadge status={p.latestBuild.status} />}
                  </div>
                  <div className="sw-muted">{p.repo ?? 'No repository linked'}</div>
                  <div className="foot">
                    {p.latestBuild ? (
                      <>
                        <span>Build #{p.latestBuild.number} · {p.latestBuild.branch} · {timeAgo(p.latestBuild.createdAt)}</span>
                        <BuildCountsText build={p.latestBuild} />
                      </>
                    ) : <span className="sw-muted">No builds yet</span>}
                  </div>
                </Link>
              ))}
            </div>
          )}
      </main>
    </Shell>
  );
}
