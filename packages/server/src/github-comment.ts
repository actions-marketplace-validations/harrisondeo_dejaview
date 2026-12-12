import type { BuildCounts } from './builds.ts';
import type { Build, Diff } from './db/schema.ts';

/** Marks Snapwise's own comment, so it is updated instead of posted again. */
export const COMMENT_MARKER = '<!-- snapwise:pr-summary -->';
/** Rows in the table; the rest are counted. Keeps the comment short. */
export const MAX_ROWS = 25;

type CommentDiff = Pick<Diff, 'id' | 'title' | 'name' | 'viewport' | 'kind' | 'changedPercent' | 'decision' | 'decidedBy' | 'autoApproved'>;

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** Text that is safe inside a Markdown table cell and link text. */
function cell(text: string): string {
  return text.replace(/[\\`*_[\]<>|]/g, (c) => `\\${c}`).replace(/\s+/g, ' ');
}

function heading(b: Build, counts: BuildCounts): string {
  const changes = counts.changed + counts.new;
  switch (b.status) {
    case 'passed': return '✅ Snapwise: no visual changes';
    case 'approved': return `✅ Snapwise: ${plural(changes, 'visual change')} approved`;
    case 'changes': return `🟡 Snapwise: ${plural(counts.pending, 'visual change')} to review`;
    case 'rejected': return `❌ Snapwise: ${plural(counts.rejected, 'visual change')} rejected`;
    case 'failed': return '❌ Snapwise could not process this build';
    default: return '⏳ Snapwise is comparing screenshots';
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
    if (sorted.length > MAX_ROWS) lines.push('', `…and ${sorted.length - MAX_ROWS} more. [See them all in Snapwise](${reviewUrl}).`);
    lines.push('', '</details>');
  }
  return lines.join('\n');
}
