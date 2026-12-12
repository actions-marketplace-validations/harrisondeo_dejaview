import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, useApi } from '../api.ts';
import { Shell } from '../components/Shell.tsx';
import { EmptyState, ErrorBox, Icon, Spinner } from '../components/ui.tsx';
import type { Project } from '../types.ts';

interface RepoChoice {
  fullName: string;
  defaultBranch: string;
  private: boolean;
  admin: boolean;
  projectId: string | null;
}

type ReposAnswer = { mode: 'manual' } | { mode: 'github'; installUrl: string | null; repos: RepoChoice[] };

interface Created { project: Project; token: string }

/** The GitHub Actions workflow for a new project. It signs in with GitHub's ID token: no secret to store. */
export function workflowFor(p: Pick<Project, 'defaultBranch'>, apiUrl: string): string {
  return `name: Snapwise

on:
  pull_request:
  push:
    branches: [${p.defaultBranch}]

permissions:
  contents: read
  packages: read
  id-token: write # lets the job sign in to Snapwise without a stored token

jobs:
  visual-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - run: npm run build-storybook
      - uses: harrisondeo/snapwise@main
        with:
          api-url: ${apiUrl}
`;
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return <button className="sw-button" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>;
}

function Done({ created }: { created: Created }) {
  const p = created.project;
  const workflow = workflowFor(p, location.origin);
  return (
    <section className="sw-setup" aria-live="polite">
      <h2><Icon name="check" /> {p.repo} is added</h2>
      <p>
        Add this workflow to the repository as <code>.github/workflows/snapwise.yml</code>.
        It needs no secret: GitHub Actions proves to Snapwise which repository it runs in.
        Change the Storybook build steps if your repository builds it differently.
      </p>
      <div className="sw-codeblock">
        <div className="bar"><span className="sw-muted">.github/workflows/snapwise.yml</span><CopyButton text={workflow} /></div>
        <pre>{workflow}</pre>
      </div>
      <p>The first run on <code>{p.defaultBranch}</code> makes the baseline. After that, pull requests are compared with it.</p>
      <details className="sw-details">
        <summary>Other CI systems: project token</summary>
        <p>
          For CI that is not GitHub Actions, pass this token to <code>snapwise upload</code> as <code>SNAPWISE_TOKEN</code>.
          Keep it in a secret. It is shown only once.
        </p>
        <div className="sw-codeblock">
          <div className="bar"><span className="sw-muted">Project token</span><CopyButton text={created.token} /></div>
          <pre>{created.token}</pre>
        </div>
      </details>
      <p><Link className="sw-button primary" to={`/projects/${p.id}`}>Open the project</Link></p>
    </section>
  );
}

function ManualForm({ onCreated }: { onCreated(c: Created): void }) {
  const [repo, setRepo] = useState('');
  const [branch, setBranch] = useState('main');
  const [error, setError] = useState<Error>();
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      onCreated(await api<Created>('/projects', { method: 'POST', body: { repo, defaultBranch: branch } }));
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="sw-form" onSubmit={submit}>
      <p className="sw-muted">Local sign-in is on, so Snapwise does not ask GitHub. Type the repository.</p>
      <label>Repository<span className="sw-input"><input required placeholder="owner/name" value={repo} onChange={(e) => setRepo(e.target.value)} /></span></label>
      <label>Default branch<span className="sw-input"><input required value={branch} onChange={(e) => setBranch(e.target.value)} /></span></label>
      {error && <ErrorBox error={error} />}
      <div><button className="sw-button primary" disabled={busy}>{busy ? 'Adding…' : 'Add project'}</button></div>
    </form>
  );
}

function RepoPicker({ answer, onCreated, reload }: { answer: Extract<ReposAnswer, { mode: 'github' }>; onCreated(c: Created): void; reload(): void }) {
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<Error>();
  const add = async (repo: string) => {
    setBusy(repo);
    setError(undefined);
    try {
      onCreated(await api<Created>('/projects', { method: 'POST', body: { repo } }));
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(undefined);
    }
  };
  const q = query.trim().toLowerCase();
  const shown = answer.repos.filter((r) => r.fullName.toLowerCase().includes(q));
  return (
    <>
      <section className="sw-setup">
        <h2>1. Install the Snapwise GitHub App</h2>
        <p>
          Install it on your account or organization, and choose the repositories to test.
          The app only reads the repository and posts checks and comments on pull requests.
        </p>
        <p className="row">
          {answer.installUrl && <a className="sw-button primary" href={answer.installUrl}>Install or configure the app</a>}
          <button className="sw-button" onClick={reload}>Refresh the list</button>
        </p>
      </section>
      <section className="sw-setup">
        <h2>2. Choose a repository</h2>
        {error && <ErrorBox error={error} />}
        {!answer.repos.length ? (
          <EmptyState title="No repositories yet">Install the app on a repository, then refresh the list.</EmptyState>
        ) : (
          <>
            <label className="sw-input"><Icon name="search" /><input type="search" placeholder="Filter repositories" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
            <div className="sw-table-wrap">
              <table className="sw-table sw-repos">
                <thead><tr><th>Repository</th><th>Default branch</th><th /></tr></thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.fullName}>
                      <td>{r.fullName}{r.private && <span className="sw-muted"> · private</span>}</td>
                      <td><code>{r.defaultBranch}</code></td>
                      <td className="action">
                        {r.projectId ? <Link to={`/projects/${r.projectId}`}>Open project</Link>
                          : r.admin ? <button className="sw-button" disabled={!!busy} onClick={() => add(r.fullName)}>{busy === r.fullName ? 'Adding…' : 'Add'}</button>
                          : <span className="sw-muted" title="Only repository admins can add a project">Needs admin</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
    </>
  );
}

export function NewProjectPage() {
  const res = useApi<ReposAnswer>('/github/repos');
  const [created, setCreated] = useState<Created>();
  return (
    <Shell crumbs={[{ label: 'Projects', to: '/' }, { label: 'Add a project' }]}>
      <main className="sw-page sw-narrow">
        <h1 className="sw-title">Add a project</h1>
        {created ? <Done created={created} />
          : res.error ? <ErrorBox error={res.error} onRetry={res.reload} />
          : !res.data ? <Spinner />
          : res.data.mode === 'manual' ? <ManualForm onCreated={setCreated} />
          : <RepoPicker answer={res.data} onCreated={setCreated} reload={res.reload} />}
      </main>
    </Shell>
  );
}
