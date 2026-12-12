import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router';
import { api, useApi, type Loadable } from '../api.ts';
import { ProjectHeader } from '../components/ProjectHeader.tsx';
import { Shell } from '../components/Shell.tsx';
import { CopyButton, ErrorBox, Icon, Spinner } from '../components/ui.tsx';
import type { CheckMode, Project } from '../types.ts';

interface Connection {
  auth: 'github' | 'dev';
  repoUrl: string | null;
  /** Null when the server has no GitHub App. */
  githubApp: { installed: boolean | null; installUrl: string | null; comments: boolean } | null;
}

const modes = (what: string): { mode: CheckMode; label: string; help: string }[] => [
  { mode: 'off', label: 'Off', help: `New ${what} are not shown.` },
  { mode: 'warn', label: 'Warn', help: `New ${what} are shown as warnings. Builds still pass.` },
  { mode: 'fail', label: 'Fail', help: `New ${what} need review, like visual changes. The check stays red until each one is accepted.` },
];

const CHECKS = [
  { field: 'a11yMode', label: 'Accessibility checks', modes: modes('accessibility problems') },
  { field: 'errorsMode', label: 'Story errors', modes: modes('story errors') },
] as const;

const WHO = { read: 'People who can see the repository', write: 'People with write access to the repository', admin: 'Repository admins' };

/** One section of the page: a heading, a short description, and its content. */
function Section({ title, intro, children, danger }: { title: string; intro?: ReactNode; children?: ReactNode; danger?: boolean }) {
  return (
    <section className={`sw-section${danger ? ' danger' : ''}`} aria-label={title}>
      <header><h2>{title}</h2>{intro && <p className="sw-muted">{intro}</p>}</header>
      {children && <div className="body">{children}</div>}
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return <div className="sw-setting"><strong>{label}</strong><div>{children}</div></div>;
}

/** Runs a change and keeps its error to show next to it. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await task(); } catch (e) { setError(e as Error); } finally { setBusy(false); }
  };
  return { busy, error, run };
}

function Checks({ project, onSaved }: { project: Project; onSaved(p: Project): void }) {
  const { busy, error, run } = useAction();
  const save = (field: 'a11yMode' | 'errorsMode', mode: CheckMode) => run(async () => {
    if (mode === project[field]) return;
    onSaved((await api<{ project: Project }>(`/projects/${project.id}`, { method: 'PATCH', body: { [field]: mode } })).project);
  });
  return (
    <Section title="Checks" intro="What new problems found while taking screenshots do. Changes apply to new builds.">
      {CHECKS.map((check) => (
        <Row key={check.field} label={check.label}>
          <div className="sw-seg" role="group" aria-label={check.label}>
            {check.modes.map((m) => (
              <button key={m.mode} aria-pressed={project[check.field] === m.mode} disabled={!project.canEditSettings || busy}
                onClick={() => void save(check.field, m.mode)}>{m.label}</button>
            ))}
          </div>
          <p className="sw-muted">{check.modes.find((m) => m.mode === project[check.field])?.help}</p>
        </Row>
      ))}
      {error && <ErrorBox error={error} />}
    </Section>
  );
}

function Comparison({ project, onSaved }: { project: Project; onSaved(p: Project): void }) {
  const { busy, error, run } = useAction();
  const [threshold, setThreshold] = useState(String(project.threshold));
  const [minChanged, setMinChanged] = useState(String(project.minChangedPercent));
  useEffect(() => { setThreshold(String(project.threshold)); setMinChanged(String(project.minChangedPercent)); }, [project.threshold, project.minChangedPercent]);
  const changed = Number(threshold) !== project.threshold || Number(minChanged) !== project.minChangedPercent;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const body = { threshold: Number(threshold), minChangedPercent: Number(minChanged) };
      onSaved((await api<{ project: Project }>(`/projects/${project.id}`, { method: 'PATCH', body })).project);
    });
  };
  const disabled = !project.canEditSettings || busy;
  return (
    <Section title="Comparison" intro="How different a screenshot must be to count as a change. Changes apply to new builds.">
      <form onSubmit={submit}>
        <Row label="Colour threshold">
          <label className="sw-input narrow"><input type="number" min={0} max={1} step={0.01} value={threshold} disabled={disabled}
            onChange={(e) => setThreshold(e.target.value)} aria-label="Colour threshold" /></label>
          <p className="sw-muted">From 0 to 1. A pixel whose colour differs by less than this counts as the same. Default 0.1.</p>
        </Row>
        <Row label="Smallest change">
          <label className="sw-input narrow"><input type="number" min={0} max={100} step={0.01} value={minChanged} disabled={disabled}
            onChange={(e) => setMinChanged(e.target.value)} aria-label="Smallest change" /><span className="sw-muted">%</span></label>
          <p className="sw-muted">Changes to fewer pixels than this percent of the screenshot are ignored. Default 0: every changed pixel counts.</p>
        </Row>
        <div className="sw-section-actions">
          <button className="sw-button primary" disabled={disabled || !changed}>Save</button>
        </div>
      </form>
      {error && <ErrorBox error={error} />}
    </Section>
  );
}

function ConnectionSection({ project, connection, onSaved }: { project: Project; connection: Loadable<Connection>; onSaved(p: Project): void }) {
  const sync = useAction();
  const tokenAction = useAction();
  const [token, setToken] = useState<string | null>(null);
  const [confirmToken, setConfirmToken] = useState(false);
  const c = connection.data;
  const app = c?.githubApp;

  const updateFromGitHub = () => sync.run(async () => {
    onSaved((await api<{ project: Project }>(`/projects/${project.id}/github-sync`, { method: 'POST' })).project);
  });
  const makeToken = () => tokenAction.run(async () => {
    setToken((await api<{ token: string }>(`/projects/${project.id}/token`, { method: 'POST' })).token);
    setConfirmToken(false);
  });

  return (
    <Section title="Connection" intro="Where builds come from and where results go.">
      {connection.error ? <ErrorBox error={connection.error} onRetry={connection.reload} /> : !c ? <Spinner /> : (
        <>
          <Row label="Repository">
            <div className="sw-inline">
              {c.repoUrl ? <a href={c.repoUrl} target="_blank" rel="noreferrer">{project.repo} ↗</a> : <span>{project.repo ?? 'None'}</span>}
              <span className="sw-muted">· default branch <code>{project.defaultBranch}</code></span>
              {c.auth === 'github' && project.canEditSettings && (
                <button className="sw-button" disabled={sync.busy} onClick={() => void updateFromGitHub()}>Update from GitHub</button>
              )}
            </div>
            <p className="sw-muted">Builds on the default branch become the baseline. If the branch is renamed on GitHub, update it here.</p>
            {sync.error && <ErrorBox error={sync.error} />}
          </Row>
          <Row label="GitHub App">
            {!app ? (
              <p className="sw-muted">Not set up on this Dejaview server, so pull requests get no check or comment. The server needs GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY.</p>
            ) : app.installed === false ? (
              <>
                <div className="sw-inline"><span className="sw-state bad"><Icon name="x" />Not installed on {project.repo}</span>
                  {app.installUrl && <a className="sw-button" href={app.installUrl} target="_blank" rel="noreferrer">Install it ↗</a>}</div>
                <p className="sw-muted">Without it, pull requests get no Dejaview check or comment. A repository admin installs it.</p>
              </>
            ) : app.installed === null ? (
              <p className="sw-muted">Could not ask GitHub whether the app is installed. Try again later.</p>
            ) : (
              <>
                <span className="sw-state good"><Icon name="check" />Installed</span>
                <p className="sw-muted">Pull requests get a Dejaview check{app.comments ? ' and a comment with the result' : '. Comments are off on this server (PR_COMMENTS=false)'}.</p>
              </>
            )}
          </Row>
          <Row label="Uploads">
            <p className="sw-muted">
              GitHub Actions needs no token: the workflow proves to Dejaview which repository it runs in.
              Other CI uses the project's upload token as <code>DEJAVIEW_TOKEN</code>.
            </p>
            {token ? (
              <div className="sw-codeblock">
                <div className="bar"><span className="sw-muted">New upload token: shown only once</span><CopyButton text={token} /></div>
                <pre>{token}</pre>
              </div>
            ) : project.canManage ? (
              confirmToken ? (
                <div className="sw-confirm">
                  <span>The old token stops working at once. CI that uses it fails until you give it the new one.</span>
                  <button className="sw-button" onClick={() => setConfirmToken(false)}>Cancel</button>
                  <button className="sw-button reject" disabled={tokenAction.busy} onClick={() => void makeToken()}>Make a new token</button>
                </div>
              ) : (
                <button className="sw-button" onClick={() => setConfirmToken(true)}>Make a new token</button>
              )
            ) : (
              <p className="sw-muted">Only repository admins can make a new token.</p>
            )}
            {tokenAction.error && <ErrorBox error={tokenAction.error} />}
          </Row>
        </>
      )}
    </Section>
  );
}

function Access({ project, auth, repoUrl }: { project: Project; auth: 'github' | 'dev' | undefined; repoUrl: string | null }) {
  if (auth === 'dev') {
    return <Section title="Access" intro="This server uses dev sign-in: everyone who signs in can do everything. Use GitHub sign-in for real teams." />;
  }
  const you = project.canManage ? 'You are an admin of the repository.' : project.permission === 'write' ? 'You have write access to the repository.' : 'You can see the repository, but not change it.';
  return (
    <Section title="Access" intro={<>Dejaview uses the repository's access on GitHub: there is no separate list of people. {you}</>}>
      <table className="sw-access">
        <tbody>
          <tr><td>See builds</td><td>{WHO.read}</td></tr>
          <tr><td>Approve and reject changes</td><td>{WHO.write}</td></tr>
          <tr><td>Change checks and comparison</td><td>{WHO[project.settingsAccess ?? 'write']} <span className="sw-muted">(SETTINGS_ACCESS on the server)</span></td></tr>
          <tr><td>Make a new token, delete the project</td><td>{WHO.admin}</td></tr>
        </tbody>
      </table>
      {repoUrl && <p><a href={`${repoUrl}/settings/access`} target="_blank" rel="noreferrer">Manage who has access on GitHub ↗</a></p>}
    </Section>
  );
}

function Delete({ project }: { project: Project }) {
  const navigate = useNavigate();
  const { busy, error, run } = useAction();
  const [name, setName] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api(`/projects/${project.id}`, { method: 'DELETE', body: { name } });
      navigate('/');
    });
  };
  return (
    <Section title="Delete project" danger intro="Deletes every build, review and screenshot of this project. This cannot be undone. CI uploads fail until the project is added again.">
      {project.canManage ? (
        <form onSubmit={submit} className="sw-inline">
          <label className="sw-input"><input value={name} onChange={(e) => setName(e.target.value)} placeholder={`Type ${project.name} to confirm`} aria-label="Project name" /></label>
          <button className="sw-button reject" disabled={busy || name !== project.name}>Delete project</button>
        </form>
      ) : <p className="sw-muted">Only repository admins can delete the project.</p>}
      {error && <ErrorBox error={error} />}
    </Section>
  );
}

export function ProjectSettingsPage() {
  const { id } = useParams();
  const project = useApi<{ project: Project }>(`/projects/${id}`);
  const connection = useApi<Connection>(`/projects/${id}/connection`);
  const p = project.data?.project;
  const onSaved = (updated: Project) => project.setData((prev) => prev && { project: { ...prev.project, ...updated } });
  return (
    <Shell crumbs={[{ label: 'Projects', to: '/' }, { label: p?.name ?? '…', to: `/projects/${id}` }, { label: 'Settings' }]}>
      <main className="sw-page">
        <ProjectHeader id={id!} project={p} />
        {project.error ? <ErrorBox error={project.error} onRetry={project.reload} /> : !p ? <Spinner /> : (
          <div className="sw-sections">
            {!p.canEditSettings && (
              <div className="sw-note">You can see these settings. {WHO[p.settingsAccess ?? 'write']} can change them.</div>
            )}
            <Checks project={p} onSaved={onSaved} />
            <Comparison project={p} onSaved={onSaved} />
            <ConnectionSection project={p} connection={connection} onSaved={onSaved} />
            <Access project={p} auth={connection.data?.auth} repoUrl={connection.data?.repoUrl ?? null} />
            <Delete project={p} />
          </div>
        )}
      </main>
    </Shell>
  );
}
