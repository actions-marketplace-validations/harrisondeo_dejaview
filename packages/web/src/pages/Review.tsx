import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { api, useApi } from '../api.ts';
import { Shell } from '../components/Shell.tsx';
import { ConfirmDialog, ErrorBox, Icon, Spinner, StatusBadge, EmptyState } from '../components/ui.tsx';
import { Viewer, ViewerToolbar, type ViewSettings } from '../components/Viewer.tsx';
import { IssueReview } from '../components/Issues.tsx';
import { plural, shortSha, storybookLink, timeAgo } from '../format.ts';
import type { BuildDetail, BuildSummary, CheckMode, Decision, Diff, Issue, IssueKind } from '../types.ts';

type Filter = 'pending' | 'approved' | 'rejected' | 'all';
const FILTERS: { key: Filter; label: string }[] = [
  { key: 'pending', label: 'To review' }, { key: 'approved', label: 'Approved' },
  { key: 'rejected', label: 'Rejected' }, { key: 'all', label: 'All' },
];
const KIND_LABEL = { changed: 'Changed', new: 'New', removed: 'Removed' } as const;

function matches(d: Diff, filter: Filter, query: string): boolean {
  if (filter !== 'all' && d.decision !== filter) return false;
  if (!query) return true;
  return `${d.title} ${d.name} ${d.storyId} ${d.viewport}`.toLowerCase().includes(query.toLowerCase());
}

function KindBadge({ d }: { d: Diff }) {
  return d.kind === 'changed'
    ? <span className="sw-badge changed">{d.changedPercent < 0.1 ? '<0.1' : d.changedPercent.toFixed(1)}%</span>
    : <span className={`sw-badge ${d.kind}`}>{KIND_LABEL[d.kind]}</span>;
}

function DecisionMark({ d }: { d: Diff }) {
  if (d.decision === 'approved') return <span className="sw-decision approved" title={`Approved${d.decidedBy ? ` by ${d.decidedBy}` : ''}`}><Icon name="check" /></span>;
  if (d.decision === 'rejected') return <span className="sw-decision rejected" title={`Rejected by ${d.decidedBy}`}><Icon name="x" /></span>;
  return <span className="sw-decision pending" title="Waiting for review" />;
}

function decisionText(d: Diff): string {
  if (d.decision === 'pending') return 'Waiting for review';
  if (d.autoApproved) return d.decidedBy === 'removed' ? 'Removed: no review needed' : 'Accepted as the first baseline';
  const when = d.decidedAt ? ` ${timeAgo(d.decidedAt)}` : '';
  return `${d.decision === 'approved' ? 'Approved' : 'Rejected'} by ${d.decidedBy}${when}`;
}

export function ReviewPage() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const detail = useApi<BuildDetail>(`/builds/${id}`);
  const diffsRes = useApi<{ diffs: Diff[] }>(`/builds/${id}/diffs`);
  const diffs = useMemo(() => diffsRes.data?.diffs ?? [], [diffsRes.data]);
  const a11yRes = useApi<{ mode: CheckMode | null; issues: Issue[] }>(`/builds/${id}/a11y`);
  const errorsRes = useApi<{ mode: CheckMode | null; issues: Issue[] }>(`/builds/${id}/errors`);
  const issuesOf = useMemo(() => ({ a11y: a11yRes.data?.issues ?? [], errors: errorsRes.data?.issues ?? [] }), [a11yRes.data, errorsRes.data]);
  const issueRes = { a11y: a11yRes, errors: errorsRes };
  const [tabChoice, setTab] = useState<'visual' | IssueKind | null>(null);
  // The tab picked, or the one the link asks for; if that one is empty, the first with something in it.
  // A check's tab shows when the check is on, even with nothing new.
  const shown = (kind: IssueKind) => issuesOf[kind].length > 0 || (!!issueRes[kind].data?.mode && issueRes[kind].data?.mode !== 'off');
  const fresh = (kind: IssueKind) => issuesOf[kind].filter((i) => !i.known);
  const tab = (() => {
    const asked = tabChoice ?? params.get('tab');
    if (asked === 'visual' || ((asked === 'a11y' || asked === 'errors') && shown(asked))) return asked;
    return diffs.length ? 'visual' : fresh('a11y').length ? 'a11y' : fresh('errors').length ? 'errors' : 'visual';
  })();

  const [filter, setFilter] = useState<Filter | null>(null);
  const [query, setQuery] = useState('');
  const [view, setView] = useState<ViewSettings>({ mode: 'side', zoom: 'fit', opacity: 70, outlines: true, heatmap: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [confirm, setConfirm] = useState<null | { folder?: string; count: number }>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // Start on "To review" when there is something to review, unless a link
  // (for example from the pull request comment) opens a story that is not.
  const linked = diffs.find((d) => d.id === params.get('diff'));
  const activeFilter: Filter = filter
    ?? (diffs.some((d) => d.decision === 'pending') && (!linked || linked.decision === 'pending') ? 'pending' : 'all');
  const visible = useMemo(() => diffs.filter((d) => matches(d, activeFilter, query)), [diffs, activeFilter, query]);
  const selectedId = params.get('diff');
  const current = visible.find((d) => d.id === selectedId) ?? visible[0] ?? null;
  const index = current ? visible.indexOf(current) : -1;

  const select = useCallback((d: Diff | undefined) => {
    if (!d) return;
    setParams((p) => { const n = new URLSearchParams(p); n.set('diff', d.id); return n; }, { replace: true });
  }, [setParams]);

  useEffect(() => {
    document.querySelector('.sw-item[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [current?.id]);

  const project = detail.data?.project;
  const build = detail.data?.build;
  const canReview = project?.permission === 'write' && !!build && ['changes', 'approved', 'rejected'].includes(build.status);

  const applyBuild = (b: BuildSummary) => detail.setData((prev) => prev && { ...prev, build: { ...prev.build, ...b } });

  const review = async (decision: Decision, target: { diffIds?: string[]; all?: boolean; folder?: string }) => {
    if (!canReview || busy) return;
    setBusy(true);
    setError(null);
    // Pick where to go next before the list changes.
    const nextDiff = target.diffIds?.length === 1 ? (visible[index + 1] ?? visible[index - 1]) : undefined;
    try {
      const res = await api<{ build: BuildSummary }>(`/builds/${id}/review`, { method: 'POST', body: { decision, ...target } });
      applyBuild(res.build);
      if (target.diffIds) {
        const ids = new Set(target.diffIds);
        diffsRes.setData((prev) => prev && {
          diffs: prev.diffs.map((d) => (ids.has(d.id)
            ? { ...d, decision, decidedBy: decision === 'pending' ? null : (d.decidedBy && decision === d.decision ? d.decidedBy : 'you'), decidedAt: decision === 'pending' ? null : new Date().toISOString() }
            : d)),
        });
        diffsRes.reload();
        if (decision !== 'pending' && activeFilter === 'pending' && nextDiff) select(nextDiff);
        else if (decision !== 'pending' && activeFilter === 'all') select(visible[index + 1]);
      } else {
        diffsRes.reload();
      }
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const reviewIssues = async (kind: IssueKind, decision: Decision, issueIds: string[]) => {
    if (!canReview || busy || !issueIds.length) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ build: BuildSummary }>(`/builds/${id}/${kind}/review`, { method: 'POST', body: { decision, issueIds } });
      applyBuild(res.build);
      issueRes[kind].reload();
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const reviewCurrent = (decision: Decision) => {
    if (current && !current.autoApproved) void review(decision, { diffIds: [current.id] });
  };

  // Keyboard shortcuts.
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyHandler.current = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t instanceof HTMLInputElement && t.type !== 'checkbox' && t.type !== 'range') {
      if (e.key === 'Escape') t.blur();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || confirm || tab !== 'visual') return;
    const k = e.key.toLowerCase();
    if (k === 'j') select(visible[index + 1]);
    else if (k === 'k') select(visible[index - 1]);
    else if (k === 'a') reviewCurrent('approved');
    else if (k === 'r') reviewCurrent('rejected');
    else if (k === 'u') reviewCurrent('pending');
    else if (k === '1') setView((v) => ({ ...v, mode: 'side' }));
    else if (k === '2') setView((v) => ({ ...v, mode: 'slider' }));
    else if (k === '3') setView((v) => ({ ...v, mode: 'highlight' }));
    else if (k === 'h') setView((v) => ({ ...v, mode: 'side', heatmap: !v.heatmap }));
    else if (k === '/') { e.preventDefault(); searchRef.current?.focus(); }
    else return;
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  const counts = (f: Filter) => diffs.filter((d) => matches(d, f, '')).length;
  const pendingCount = counts('pending');
  const groups = useMemo(() => {
    const out: { title: string; items: Diff[] }[] = [];
    for (const d of visible) {
      if (out.at(-1)?.title !== d.title) out.push({ title: d.title, items: [] });
      out.at(-1)!.items.push(d);
    }
    return out;
  }, [visible]);

  const crumbs = [
    { label: 'Projects', to: '/' },
    { label: project?.name ?? '…', to: project ? `/projects/${project.id}` : undefined },
    { label: build ? `Build #${build.number}` : '…' },
  ];

  const loadError = detail.error ?? diffsRes.error ?? a11yRes.error ?? errorsRes.error;
  if (loadError) {
    return <Shell crumbs={crumbs}><main className="sw-page"><ErrorBox error={loadError} onRetry={() => { detail.reload(); diffsRes.reload(); a11yRes.reload(); errorsRes.reload(); }} /></main></Shell>;
  }
  if (!build || !diffsRes.data || !a11yRes.data || !errorsRes.data) return <Shell crumbs={crumbs}><main className="sw-page"><Spinner /></main></Shell>;

  const waiting = (list: Issue[]) => list.filter((i) => i.blocking && !i.autoApproved && i.decision === 'pending').length;
  // The number is the new ones only: those already in the baseline are not counted.
  const issueTab = (kind: IssueKind, label: string) => shown(kind) && (
    <button role="tab" aria-pressed={tab === kind} aria-selected={tab === kind} onClick={() => setTab(kind)}
      title={`${fresh(kind).length} new, ${issuesOf[kind].length - fresh(kind).length} already in the baseline`}>
      {label}<span className={`n${waiting(issuesOf[kind]) ? ' attention' : ''}`}>{fresh(kind).length}</span>
    </button>
  );
  const tabs = (shown('a11y') || shown('errors')) && (
    <div className="sw-seg sw-tabs" role="tablist" aria-label="What to review">
      <button role="tab" aria-pressed={tab === 'visual'} aria-selected={tab === 'visual'} onClick={() => setTab('visual')}>
        Visual<span className="n">{diffs.length}</span>
      </button>
      {issueTab('a11y', 'Accessibility')}
      {issueTab('errors', 'Errors')}
    </div>
  );

  const actions = tab === 'visual' && canReview && pendingCount > 0 && (
    <button className="sw-button approve" disabled={busy} onClick={() => setConfirm({ count: pendingCount })}>
      <Icon name="check" />Approve all {pendingCount}
    </button>
  );

  return (
    <Shell crumbs={crumbs} actions={actions}>
      <div className="sw-buildbar">
        <StatusBadge status={build.status} />
        <span className="branch">{build.branch}</span>
        {build.prNumber != null && <span className="sw-muted">PR #{build.prNumber}</span>}
        <code title={build.commitSha}>{shortSha(build.commitSha)}</code>
        {detail.data?.base
          ? <span className="sw-muted">compared with <Link to={`/builds/${detail.data.base.id}`}>#{detail.data.base.number}</Link> ({detail.data.base.branch})</span>
          : <span className="sw-muted">no baseline</span>}
        <span className="sw-muted">· {plural(build.counts.snapshots, 'snapshot')}</span>
        {storybookLink(build) && <a href={storybookLink(build)!} target="_blank" rel="noreferrer" title={build.storybookHosted ? "This build's own Storybook, hosted by Dejaview" : undefined}>Storybook ↗</a>}
        {project?.permission === 'read' && <span className="sw-badge">View only</span>}
      </div>
      {error && <div className="sw-banner"><ErrorBox error={error} /></div>}
      {build.status === 'failed' && <div className="sw-banner"><ErrorBox error={new Error(build.error ?? 'Processing failed')} /></div>}
      {build.status === 'superseded' && (
        <div className="sw-banner">
          <div className="sw-note" role="status">
            A newer build of this branch replaced this one before it was reviewed
            {detail.data?.supersededBy && <>: <Link to={`/builds/${detail.data.supersededBy.id}`}>build #{detail.data.supersededBy.number}</Link></>}.
            {' '}Review the newer build instead. This one can no longer be reviewed.
          </div>
        </div>
      )}
      {['uploading', 'diffing'].includes(build.status) ? (
        <EmptyState title={build.status === 'uploading' ? 'Waiting for uploads' : 'Comparing screenshots'}>
          {build.status === 'uploading' ? `${build.shardsCompleted} of ${build.shardTotal} shards uploaded.` : 'This page updates when it is done.'}
          <div style={{ marginTop: 12 }}><button className="sw-button" onClick={() => { detail.reload(); diffsRes.reload(); }}>Refresh</button></div>
        </EmptyState>
      ) : tab === 'visual' && !diffs.length ? (
        tabs ? (
          <div className="sw-body">
            <aside className="sw-sidebar"><div className="tools">{tabs}</div></aside>
            <main className="sw-main"><EmptyState title="No visual changes">All {plural(build.counts.snapshots, 'snapshot')} match the baseline.</EmptyState></main>
          </div>
        ) : <EmptyState title="No visual changes">All {plural(build.counts.snapshots, 'snapshot')} match the baseline.</EmptyState>
      ) : tab !== 'visual' ? (
        <IssueReview key={tab} kind={tab} issues={issuesOf[tab]} mode={issueRes[tab].data!.mode} canReview={canReview} busy={busy} tabs={tabs}
          storyLink={(storyId) => storybookLink(build, storyId)} onReview={(d, ids) => void reviewIssues(tab, d, ids)} />
      ) : (
        <div className="sw-body">
          <aside className="sw-sidebar">
            <div className="tools">
              {tabs}
              <label className="sw-input"><Icon name="search" /><input ref={searchRef} type="search" placeholder="Filter stories" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
              <div className="sw-filters">
                {FILTERS.map((f) => (
                  <button key={f.key} aria-pressed={activeFilter === f.key} onClick={() => setFilter(f.key)}>
                    {f.label}<span className="n">{counts(f.key)}</span>
                  </button>
                ))}
              </div>
            </div>
            <nav className="sw-list" aria-label="Stories">
              {!visible.length && <div className="sw-group">{activeFilter === 'pending' ? 'Nothing left to review' : 'No matching stories'}</div>}
              {groups.map((g) => {
                const pendingInGroup = g.items.filter((d) => d.decision === 'pending').length;
                return (
                  <div key={g.title}>
                    <div className="sw-group with-action">
                      <span>{g.title}</span>
                      {canReview && pendingInGroup > 1 && (
                        <button className="sw-link" onClick={() => setConfirm({ folder: g.title, count: pendingInGroup })}>Approve {pendingInGroup}</button>
                      )}
                    </div>
                    {g.items.map((d) => (
                      <button key={d.id} className="sw-item" aria-current={d.id === current?.id} onClick={() => select(d)}>
                        <img className="sw-thumb" src={(d.urls.head ?? d.urls.base)!} alt="" loading="lazy" />
                        <span><div className="title">{d.name}</div><div className="meta">{d.viewport}</div></span>
                        <span className="end"><KindBadge d={d} /><DecisionMark d={d} /></span>
                      </button>
                    ))}
                  </div>
                );
              })}
            </nav>
          </aside>
          <main className="sw-main">
            {current ? (
              <>
                <div className="sw-storyhead">
                  <div><div className="path">{current.title}</div><h1>{current.name}</h1></div>
                  <span className="sw-badge">{current.viewport}</span>
                  <KindBadge d={current} />
                  {current.kind !== 'removed' && storybookLink(build, current.storyId) && (
                    <a className="sw-storylink" href={storybookLink(build, current.storyId)!} target="_blank" rel="noreferrer">Open in Storybook ↗</a>
                  )}
                  <span className={`sw-decision-text ${current.decision}`}>{decisionText(current)}</span>
                  <div className="nav">
                    <span className="sw-muted count">{index + 1} of {visible.length}</span>
                    <button className="sw-button icon" title="Previous (K)" onClick={() => select(visible[index - 1])} disabled={index <= 0}><Icon name="chevronLeft" /></button>
                    <button className="sw-button icon" title="Next (J)" onClick={() => select(visible[index + 1])} disabled={index >= visible.length - 1}><Icon name="chevronRight" /></button>
                    {canReview && !current.autoApproved && (
                      current.decision === 'pending' ? (
                        <>
                          <button className="sw-button reject" disabled={busy} onClick={() => reviewCurrent('rejected')} title="Reject (R)"><Icon name="x" />Reject</button>
                          <button className="sw-button approve" disabled={busy} onClick={() => reviewCurrent('approved')} title="Approve (A)"><Icon name="check" />Approve</button>
                        </>
                      ) : (
                        <button className="sw-button" disabled={busy} onClick={() => reviewCurrent('pending')} title="Undo (U)">Undo</button>
                      )
                    )}
                  </div>
                </div>
                <ViewerToolbar d={current} view={view} onChange={(v) => setView((old) => ({ ...old, ...v }))} />
                <Viewer key={current.id} d={current} view={view} onZoom={(zoom) => setView((v) => ({ ...v, zoom }))} />
                <div className="sw-hints">
                  <span><kbd>J</kbd><kbd>K</kbd> next / previous</span>
                  {canReview && <span><kbd>A</kbd> approve <kbd>R</kbd> reject <kbd>U</kbd> undo</span>}
                  <span><kbd>1</kbd><kbd>2</kbd><kbd>3</kbd> view</span>
                  <span><kbd>H</kbd> heatmap</span>
                  <span><kbd>/</kbd> filter</span>
                </div>
              </>
            ) : (
              <EmptyState title={activeFilter === 'pending' ? 'All changes reviewed' : 'Nothing here'}>
                {activeFilter === 'pending' ? 'Every change in this build has a decision.' : 'Try another filter.'}
              </EmptyState>
            )}
          </main>
        </div>
      )}
      <ConfirmDialog
        open={!!confirm}
        title={confirm?.folder ? `Approve ${confirm.folder}?` : 'Approve all changes?'}
        confirmLabel={`Approve ${confirm?.count ?? ''}`}
        onCancel={() => setConfirm(null)}
        onConfirm={() => { const c = confirm!; setConfirm(null); void review('approved', c.folder ? { folder: c.folder } : { all: true }); }}
      >
        {confirm && `This approves ${plural(confirm.count, 'change')} waiting for review${confirm.folder ? ` in ${confirm.folder} and the folders under it` : ''}. You can undo each one afterwards.`}
      </ConfirmDialog>
    </Shell>
  );
}
