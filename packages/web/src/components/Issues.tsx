import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { plural, timeAgo } from '../format.ts';
import type { CheckMode, Decision, Issue, IssueKind } from '../types.ts';
import { EmptyState, Icon } from './ui.tsx';

/** All problems of one story at one viewport. */
export interface IssueStory {
  key: string;
  storyId: string;
  title: string;
  name: string;
  viewport: string;
  issues: Issue[];
}

/** One broken rule in a story, with its elements. */
interface RuleGroup {
  rule: string;
  impact: Issue['impact'];
  help: string;
  helpUrl: string;
  issues: Issue[];
}

export function groupIssueStories(issues: Issue[]): IssueStory[] {
  const out = new Map<string, IssueStory>();
  for (const i of issues) {
    const key = `${i.storyId}\u0000${i.viewport}`;
    if (!out.has(key)) out.set(key, { key, storyId: i.storyId, title: i.title, name: i.name, viewport: i.viewport, issues: [] });
    out.get(key)!.issues.push(i);
  }
  return [...out.values()];
}

const IMPACT_ORDER = { critical: 0, serious: 1, moderate: 2, minor: 3 } as const;
const impactRank = (i: Issue['impact']) => (i ? IMPACT_ORDER[i] : 4);

function rulesOf(story: IssueStory): RuleGroup[] {
  const out = new Map<string, RuleGroup>();
  for (const i of story.issues) {
    if (!out.has(i.rule)) out.set(i.rule, { rule: i.rule, impact: i.impact, help: i.help, helpUrl: i.helpUrl, issues: [] });
    out.get(i.rule)!.issues.push(i);
  }
  // Story errors: uncaught errors first, then console errors, then failed requests.
  const errorRank = (rule: string) => Object.keys(ERROR_TYPES).indexOf(rule);
  return [...out.values()].sort((a, b) => impactRank(a.impact) - impactRank(b.impact) || errorRank(a.rule) - errorRank(b.rule) || a.rule.localeCompare(b.rule));
}

export function ImpactBadge({ impact }: { impact: Issue['impact'] }) {
  return <span className={`sw-badge impact-${impact ?? 'unknown'}`}>{impact ? impact[0].toUpperCase() + impact.slice(1) : 'Check failed'}</span>;
}

const ERROR_TYPES: Record<string, { label: string; impact: string }> = {
  'uncaught-error': { label: 'Uncaught error', impact: 'serious' },
  'console-error': { label: 'Console error', impact: 'moderate' },
  'request-failed': { label: 'Request failed', impact: 'moderate' },
};

function ErrorTypeBadge({ type }: { type: string }) {
  const t = ERROR_TYPES[type] ?? { label: type, impact: 'unknown' };
  return <span className={`sw-badge impact-${t.impact}`}>{t.label}</span>;
}

/** Words that differ between the two checks. */
const WORDS: Record<IssueKind, { one: string; none: string; nav: string; shot: string; warnOnly: string; todo: string }> = {
  a11y: {
    one: 'problem',
    none: 'No new accessibility problems',
    nav: 'Stories with accessibility problems',
    shot: 'New screenshot · problem elements outlined',
    warnOnly: 'Warnings only: this project does not fail builds on accessibility problems. You can change this on the Settings tab.',
    todo: 'These problems are only warnings: their stories are marked "todo" in Storybook.',
  },
  errors: {
    one: 'error',
    none: 'No new story errors',
    nav: 'Stories with errors',
    shot: 'New screenshot',
    warnOnly: 'Warnings only: this project does not fail builds on story errors. You can change this on the Settings tab.',
    todo: 'These errors are only warnings.',
  },
};

/** The story's overall state, for the list: anything rejected, anything waiting, or all decided. */
function storyState(s: IssueStory): 'known' | 'warning' | Decision {
  if (s.issues.every((i) => i.known)) return 'known';
  const blocking = s.issues.filter((i) => i.blocking && !i.autoApproved);
  if (!blocking.length) return 'warning';
  if (blocking.some((i) => i.decision === 'rejected')) return 'rejected';
  if (blocking.some((i) => i.decision === 'pending')) return 'pending';
  return 'approved';
}

function StateMark({ state }: { state: 'known' | 'warning' | Decision }) {
  if (state === 'known') return <span className="sw-decision known" title="Already in the baseline" />;
  if (state === 'approved') return <span className="sw-decision approved" title="Accepted"><Icon name="check" /></span>;
  if (state === 'rejected') return <span className="sw-decision rejected" title="Rejected"><Icon name="x" /></span>;
  if (state === 'pending') return <span className="sw-decision pending" title="Waiting for review" />;
  return <span className="sw-decision warning" title="Warning only">!</span>;
}

function decisionText(i: Issue): string {
  if (i.known) return 'Already in the baseline';
  if (i.autoApproved) return 'Accepted as the first baseline';
  if (!i.blocking) return 'Warning';
  if (i.decision === 'pending') return 'Waiting for review';
  const when = i.decidedAt ? ` ${timeAgo(i.decidedAt)}` : '';
  return `${i.decision === 'approved' ? 'Accepted' : 'Rejected'} by ${i.decidedBy}${when}`;
}

/** For example "2 new problems · 1 already in the baseline". */
function storyCountText(list: Issue[], one: string): string {
  const known = list.filter((i) => i.known).length;
  const fresh = list.length - known;
  return [fresh && plural(fresh, `new ${one}`), known && `${known} already in the baseline`].filter(Boolean).join(' · ');
}

/** Screenshot with the problem elements outlined and numbered. */
function Shot({ story, numbers, active, label, onPick }: { story: IssueStory; numbers: Map<string, number>; active: string | null; label: string; onPick(id: string): void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const image = story.issues.find((i) => i.image)?.image;
  if (!image) return <div className="sw-canvas" ref={ref}><div className="sw-muted">No screenshot for this story.</div></div>;
  const scale = width ? Math.min(1, (width - 48) / image.width) : 1;
  return (
    <div className="sw-canvas" ref={ref}>
      <div className="sw-shot">
        <div className="label">{label}</div>
        <div className="sw-frame" style={{ width: image.width * scale, height: image.height * scale }}>
          <img className="sw-layer" src={image.url} width={Math.round(image.width * scale)} height={Math.round(image.height * scale)} alt="" draggable={false} />
          {story.issues.filter((i) => i.box).map((i) => (
            <button key={i.id} className={`sw-a11y-box${active === i.id ? ' active' : ''}${i.known ? ' known' : ''}`} aria-label={`Problem ${numbers.get(i.id)}: ${i.help}`}
              style={{ left: i.box!.x * scale, top: i.box!.y * scale, width: i.box!.width * scale, height: i.box!.height * scale }}
              onClick={() => onPick(i.id)}>
              <span>{numbers.get(i.id)}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * Review of one check: accessibility problems or story errors. New ones are
 * reviewed (or are warnings); "All" also lists those the baseline already had.
 */
export function IssueReview(props: {
  kind: IssueKind;
  issues: Issue[];
  mode: CheckMode | null;
  canReview: boolean;
  busy: boolean;
  tabs: ReactNode;
  /** A link to the story in this build's Storybook, when there is one. */
  storyLink?(storyId: string): string | null;
  onReview(decision: Decision, ids: string[]): void;
}) {
  const { kind, canReview, busy } = props;
  const words = WORDS[kind];
  const newIssues = useMemo(() => props.issues.filter((i) => !i.known), [props.issues]);
  const knownCount = props.issues.length - newIssues.length;
  const [showChoice, setShow] = useState<'new' | 'all' | null>(null);
  const show = showChoice ?? (newIssues.length ? 'new' : 'all');
  const issues = show === 'new' ? newIssues : props.issues;
  const stories = useMemo(() => groupIssueStories(issues), [issues]);
  const [selected, setSelected] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const current = stories.find((s) => s.key === selected) ?? stories[0] ?? null;
  const index = current ? stories.indexOf(current) : -1;
  const warningsOnly = newIssues.length > 0 && newIssues.every((i) => !i.blocking || i.autoApproved);

  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyHandler.current = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'j' && stories[index + 1]) setSelected(stories[index + 1].key);
    else if (k === 'k' && stories[index - 1]) setSelected(stories[index - 1].key);
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);
  useEffect(() => {
    document.querySelector('.sw-item[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
    setActive(null);
  }, [current?.key]);

  const groups = useMemo(() => {
    const out: { title: string; items: IssueStory[] }[] = [];
    for (const s of stories) {
      if (out.at(-1)?.title !== s.title) out.push({ title: s.title, items: [] });
      out.at(-1)!.items.push(s);
    }
    return out;
  }, [stories]);

  const rules = current ? rulesOf(current) : [];
  const numbers = new Map(rules.flatMap((r) => r.issues).map((i, n) => [i.id, n + 1]));
  const reviewable = (list: Issue[]) => list.filter((i) => i.blocking && !i.autoApproved);
  const pendingIn = (list: Issue[]) => reviewable(list).filter((i) => i.decision === 'pending');

  const decide = (list: Issue[]) => {
    const pending = pendingIn(list);
    const decided = reviewable(list).filter((i) => i.decision !== 'pending');
    if (!canReview || !reviewable(list).length) return null;
    return pending.length ? (
      <>
        <button className="sw-button reject" disabled={busy} onClick={() => props.onReview('rejected', pending.map((i) => i.id))}><Icon name="x" />Reject</button>
        <button className="sw-button approve" disabled={busy} onClick={() => props.onReview('approved', pending.map((i) => i.id))}><Icon name="check" />Accept{pending.length > 1 ? ` ${pending.length}` : ''}</button>
      </>
    ) : (
      <button className="sw-button" disabled={busy} onClick={() => props.onReview('pending', decided.map((i) => i.id))}>Undo</button>
    );
  };

  return (
    <div className="sw-body">
      <aside className="sw-sidebar">
        <div className="tools">
          {props.tabs}
          {knownCount > 0 && (
            <div className="sw-filters">
              <button aria-pressed={show === 'new'} onClick={() => { setShow('new'); setSelected(null); }} title="New since the baseline">New<span className="n">{newIssues.length}</span></button>
              <button aria-pressed={show === 'all'} onClick={() => { setShow('all'); setSelected(null); }} title="Also those the baseline already had">All<span className="n">{props.issues.length}</span></button>
            </div>
          )}
        </div>
        {warningsOnly && (
          <div className="sw-a11y-note">
            {props.mode === 'fail' ? words.todo : words.warnOnly}
          </div>
        )}
        <nav className="sw-list" aria-label={words.nav}>
          {groups.map((g) => (
            <div key={g.title}>
              <div className="sw-group">{g.title}</div>
              {g.items.map((s) => (
                <button key={s.key} className="sw-item" aria-current={s.key === current?.key} onClick={() => setSelected(s.key)}>
                  {s.issues[0].image ? <img className="sw-thumb" src={s.issues[0].image.url} alt="" loading="lazy" /> : <span className="sw-thumb" />}
                  <span><div className="title">{s.name}</div><div className="meta">{s.viewport}</div></span>
                  <span className="end">
                    <span className="sw-badge a11y-count" title={plural(s.issues.length, words.one)}>{s.issues.length}</span>
                    <StateMark state={storyState(s)} />
                  </span>
                </button>
              ))}
            </div>
          ))}
        </nav>
      </aside>
      <main className="sw-main">
        {current ? (
          <>
            <div className="sw-storyhead">
              <div><div className="path">{current.title}</div><h1>{current.name}</h1></div>
              <span className="sw-badge">{current.viewport}</span>
              <span className="sw-muted">{storyCountText(current.issues, words.one)}</span>
              {props.storyLink?.(current.storyId) && (
                <a className="sw-storylink" href={props.storyLink(current.storyId)!} target="_blank" rel="noreferrer">Open in Storybook ↗</a>
              )}
              <div className="nav">
                <span className="sw-muted count">{index + 1} of {stories.length}</span>
                <button className="sw-button icon" title="Previous (K)" onClick={() => setSelected(stories[index - 1]?.key ?? null)} disabled={index <= 0}><Icon name="chevronLeft" /></button>
                <button className="sw-button icon" title="Next (J)" onClick={() => setSelected(stories[index + 1]?.key ?? null)} disabled={index >= stories.length - 1}><Icon name="chevronRight" /></button>
                {decide(current.issues)}
              </div>
            </div>
            <div className="sw-a11y">
              <Shot story={current} numbers={numbers} active={active} label={words.shot} onPick={(id) => {
                setActive(id);
                document.getElementById(`a11y-${id}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
              }} />
              <div className="sw-a11y-list">
                {rules.map((r) => (
                  <section key={r.rule} className="sw-a11y-rule">
                    <header>
                      {kind === 'errors' ? <ErrorTypeBadge type={r.rule} /> : <><ImpactBadge impact={r.impact} /><code>{r.rule}</code></>}
                      <span className="actions">{rules.length > 1 && decide(r.issues)}</span>
                    </header>
                    <p>{r.help}{r.helpUrl && <> <a href={r.helpUrl} target="_blank" rel="noreferrer">How to fix ↗</a></>}</p>
                    <ol>
                      {r.issues.map((i) => (
                        <li key={i.id} id={`a11y-${i.id}`} className={active === i.id ? 'active' : ''}
                          onMouseEnter={() => setActive(i.id)} onMouseLeave={() => setActive((a) => (a === i.id ? null : a))}>
                          <span className="n">{numbers.get(i.id)}</span>
                          <div>
                            {i.target && <code className="target">{i.target}</code>}
                            {i.html && <pre>{i.html}</pre>}
                            <div className={`sw-decision-text ${i.blocking ? i.decision : ''}`}>{decisionText(i)}{kind === 'a11y' && !i.box && i.target ? ' · not in the screenshot' : ''}</div>
                          </div>
                        </li>
                      ))}
                    </ol>
                  </section>
                ))}
              </div>
            </div>
            <div className="sw-hints"><span><kbd>J</kbd><kbd>K</kbd> next / previous story</span></div>
          </>
        ) : (
          <EmptyState title={words.none}>
            {knownCount > 0 && <>{plural(knownCount, words.one)} already in the baseline. Choose <b>All</b> to see {knownCount === 1 ? 'it' : 'them'}.</>}
          </EmptyState>
        )}
      </main>
    </div>
  );
}
