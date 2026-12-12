import { Link } from 'react-router';
import { useApi } from '../api.ts';
import { Shell } from '../components/Shell.tsx';
import { BuildCountsText, EmptyState, ErrorBox, Spinner, StatusBadge } from '../components/ui.tsx';
import { timeAgo } from '../format.ts';
import type { Project } from '../types.ts';

export function ProjectsPage() {
  const res = useApi<{ projects: Project[]; hidden?: number }>('/projects');
  const hidden = res.data?.hidden ?? 0;
  const hiddenNote = hidden > 0 && (
    <div className="sw-note" role="status">
      <strong>{hidden === 1 ? '1 project is hidden.' : `${hidden} projects are hidden.`}</strong>{' '}
      Snapwise shows a project only when GitHub says you can read its repository.
      If you expect to see it, check that the Snapwise GitHub App is installed on that repository.
    </div>
  );
  return (
    <Shell crumbs={[{ label: 'Projects' }]}>
      <main className="sw-page">
        <div className="sw-title-row">
          <h1 className="sw-title">Projects</h1>
          <Link className="sw-button primary sw-push" to="/projects/new">Add a project</Link>
        </div>
        {res.error ? <ErrorBox error={res.error} onRetry={res.reload} />
          : !res.data ? <Spinner />
          : !res.data.projects.length ? (
            <>
              {hiddenNote}
              <EmptyState title={hidden ? 'No projects you can see' : 'No projects yet'}>
                {hidden ? 'See the note above.' : <><Link to="/projects/new">Add a project</Link> from a GitHub repository.</>}
              </EmptyState>
            </>
          ) : (
            <>
            {hiddenNote}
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
            </>
          )}
      </main>
    </Shell>
  );
}
