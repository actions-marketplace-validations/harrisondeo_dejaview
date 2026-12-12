import type { BuildCounts } from './builds.ts';
import type { Build, Diff } from './db/schema.ts';

/** Marks Dejaview's own comment, so it is updated instead of posted again. */
export const COMMENT_MARKER = '<!-- dejaview:pr-summary -->';
/** The marker from before the rename, so older comments are updated too. */
export const OLD_COMMENT_MARKER = '<!-- snapwise:pr-summary -->';
/** Rows in the table; the rest are counted. Keeps the comment short. */
export const MAX_ROWS = 25;

type CommentDiff = Pick<Diff, 'id' | 'title' | 'name' | 'viewport' | 'kind' | 'changedPercent' | 'decision' | 'decidedBy' | 'autoApproved'>;

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** Text that is safe inside a Markdown table cell and link text. */
function cell(text: string): string {
  return text.replace(/[\\`*_[\]<>|]/g, (c) => `\\${c}`).replace(/\s+/g, ' ');
}

/** "a, b and c". */
const list = (parts: string[]) => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] ?? '');

/** "2 visual changes, 1 accessibility problem and 1 story error", leaving out what is zero. */
export function changesPhrase(visual: number, a11y: number, errors = 0): string {
  return list([
    visual ? plural(visual, 'visual change') : '',
    a11y ? plural(a11y, 'accessibility problem') : '',
    errors ? plural(errors, 'story error') : '',
  ].filter(Boolean)) || 'no changes';
}

/** New issues that are only warnings, such as "2 accessibility warnings and 1 story error", or ''. */
export function warningsPhrase(counts: BuildCounts): string {
  return list([
    counts.a11yWarnings ? plural(counts.a11yWarnings, 'accessibility warning') : '',
    counts.errorsWarnings ? plural(counts.errorsWarnings, 'story error') : '',
  ].filter(Boolean));
}

/** The accessibility and story error parts of a summary line, or ''. */
export function issueFacts(counts: BuildCounts): string {
  const fact = (total: number, warnings: number, what: string) => {
    if (!total) return '';
    const note = warnings ? ` (${warnings === total ? '' : `${warnings} `}${warnings === 1 ? 'warning' : 'warnings'})` : '';
    return `${plural(total, what)}${note}`;
  };
  return [
    fact(counts.a11yNew, counts.a11yWarnings, 'new accessibility problem'),
    fact(counts.errorsNew, counts.errorsWarnings, 'new story error'),
  ].filter(Boolean).join(' · ');
}

function heading(b: Build, counts: BuildCounts): string {
  const changes = counts.changed + counts.new;
  const warnings = warningsPhrase(counts);
  const warn = warnings ? ` · ⚠️ ${warnings}` : '';
  switch (b.status) {
    case 'passed': return `✅ Dejaview: no visual changes${warn}`;
    case 'approved': return `✅ Dejaview: ${changesPhrase(changes, counts.a11yAccepted, counts.errorsAccepted)} approved${warn}`;
    case 'changes': return `🟡 Dejaview: ${changesPhrase(counts.pending, counts.a11yPending, counts.errorsPending)} to review${warn}`;
    case 'rejected': return `❌ Dejaview: ${changesPhrase(counts.rejected, counts.a11yRejected, counts.errorsRejected)} rejected${warn}`;
    case 'failed': return '❌ Dejaview could not process this build';
    default: return '⏳ Dejaview is comparing screenshots';
  }
}

function change(d: CommentDiff): string {
  if (d.kind === 'new') return 'New story';
  if (d.kind === 'removed') return 'Removed';
  return d.changedPercent < 0.01 ? '< 0.01%' : `${d.changedPercent.toFixed(2)}%`;
}

function decision(d: CommentDiff): string {
  if (d.kind === 'removed' && d.autoApproved) return '—';
  const who = d.decidedBy ? ` by ${cell(d.decidedBy)}` : '';
  if (d.decision === 'approved') return `✅ Approved${who}`;
  if (d.decision === 'rejected') return `❌ Rejected${who}`;
  return '🟡 To review';
}

const ORDER = { rejected: 0, pending: 1, approved: 2 } as const;

/**
 * The pull request comment for a build: a heading with the result, one line
 * with the counts and a review link, and the changed stories folded away in a
 * collapsible section.
 */
export function commentBodyFor(b: Build, counts: BuildCounts, diffs: CommentDiff[], reviewUrl: string): string {
  const facts = [
    counts.changed ? `${counts.changed} changed` : '',
    counts.new ? `${counts.new} new` : '',
    counts.removed ? `${counts.removed} removed` : '',
    issueFacts(counts),
  ].filter(Boolean).join(' · ') || plural(counts.snapshots, 'snapshot');
  const lines = [COMMENT_MARKER, `### ${heading(b, counts)}`, '', `Build #${b.number} · ${facts} · [Open the review](${reviewUrl})`];

  if (b.status === 'failed') {
    lines.push('', `> ${cell(b.error ?? 'Unknown error')}`);
    return lines.join('\n');
  }

  const sorted = [...diffs].sort((x, y) => ORDER[x.decision] - ORDER[y.decision]
    || x.title.localeCompare(y.title) || x.name.localeCompare(y.name) || x.viewport.localeCompare(y.viewport));
  if (sorted.length) {
    // GitHub needs the blank lines around the table inside <details>.
    lines.push('', `<details><summary>${plural(sorted.length, 'changed story', 'changed stories')}</summary>`, '',
      '| Story | Viewport | Change | Status |', '| --- | --- | --- | --- |');
    for (const d of sorted.slice(0, MAX_ROWS)) {
      lines.push(`| [${cell(`${d.title} › ${d.name}`)}](${reviewUrl}?diff=${d.id}) | ${cell(d.viewport)} | ${change(d)} | ${decision(d)} |`);
    }
    if (sorted.length > MAX_ROWS) lines.push('', `…and ${sorted.length - MAX_ROWS} more. [See them all in Dejaview](${reviewUrl}).`);
    lines.push('', '</details>');
  }
  return lines.join('\n');
}
