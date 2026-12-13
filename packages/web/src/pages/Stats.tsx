import { useState } from 'react';
import { useParams } from 'react-router';
import { useApi } from '../api.ts';
import { BarChart } from '../components/BarChart.tsx';
import { ProjectHeader } from '../components/ProjectHeader.tsx';
import { Shell } from '../components/Shell.tsx';
import { ErrorBox, Spinner } from '../components/ui.tsx';
import { compactNumber, formatBytes } from '../format.ts';
import type { Project, ProjectStats, StatsPeriod, UsagePoint } from '../types.ts';

const PERIODS: { value: StatsPeriod; label: string; range: string }[] = [
  { value: 'day', label: 'Days', range: 'last 30 days' },
  { value: 'week', label: 'Weeks', range: 'last 12 weeks' },
  { value: 'month', label: 'Months', range: 'last 12 months' },
];

/** Short name of the period that starts on `iso` (a UTC date). */
function periodLabel(iso: string, period: StatsPeriod, long = false): string {
  const d = new Date(`${iso}T00:00:00Z`);
  const fmt = (o: Intl.DateTimeFormatOptions) => d.toLocaleDateString('en-GB', { timeZone: 'UTC', ...o });
  if (period === 'month') return fmt({ month: 'short', year: long ? 'numeric' : '2-digit' });
  if (period === 'week') return long ? `Week of ${fmt({ day: 'numeric', month: 'short', year: 'numeric' })}` : fmt({ day: 'numeric', month: 'short' });
  return fmt(long ? { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' });
}

const added = (u: Pick<UsagePoint, 'imageBytes' | 'diffBytes' | 'storybookBytes'>) => u.imageBytes + u.diffBytes + u.storybookBytes;

export function StatsPage() {
  const { id } = useParams();
  const project = useApi<{ project: Project }>(`/projects/${id}`);
  const [period, setPeriod] = useState<StatsPeriod>('day');
  const res = useApi<{ stats: ProjectStats }>(`/projects/${id}/stats?period=${period}`);
  const p = project.data?.project;
  const s = res.data?.stats;
  // Label what was loaded: the old numbers stay on screen while a new period loads.
  const range = PERIODS.find((x) => x.value === (s?.period ?? period))!.range;
  const sum = (f: (u: UsagePoint) => number) => s?.series.reduce((a, u) => a + f(u), 0) ?? 0;

  return (
    <Shell crumbs={[{ label: 'Projects', to: '/' }, { label: p?.name ?? '…', to: `/projects/${id}` }, { label: 'Stats' }]}>
      <main className="sw-page">
        <ProjectHeader id={id!} project={p} actions={(
          <div className="sw-seg" role="group" aria-label="Group by">
            {PERIODS.map((x) => (
              <button key={x.value} aria-pressed={period === x.value} onClick={() => setPeriod(x.value)}>{x.label}</button>
            ))}
          </div>
        )} />
        {res.error ? <ErrorBox error={res.error} onRetry={res.reload} />
          : !s ? <Spinner />
          : (
            <div className="sw-stats">
              <div className="sw-tiles">
                <Tile label={`Snapshots, ${range}`} value={compactNumber(sum((u) => u.snapshots))} />
                <Tile label={`Builds, ${range}`} value={compactNumber(sum((u) => u.builds))} />
                <Tile label={`Storage added, ${range}`} value={formatBytes(sum(added))} />
                <Tile label="Stored now" value={formatBytes(s.stored.imageBytes + s.stored.diffBytes + s.stored.storybookBytes)}
                  note={`${compactNumber(s.stored.images)} screenshots, ${formatBytes(s.stored.diffBytes)} of diffs${s.stored.storybookFiles ? `, ${formatBytes(s.stored.storybookBytes)} of hosted Storybooks` : ''}, from ${compactNumber(s.stored.builds)} builds kept${s.stored.unsized ? `. Still measuring ${compactNumber(s.stored.unsized)} older screenshots` : ''}`} />
              </div>

              <section className="sw-section sw-chart-card">
                <h2>Snapshots</h2>
                <p className="sw-muted">Screenshots taken by each build, per {s.period}, {range}.</p>
                <BarChart label={`Snapshots per ${s.period}`} format={compactNumber}
                  bars={s.series.map((u) => ({ key: u.start, label: periodLabel(u.start, s.period), value: u.snapshots }))} />
              </section>

              <section className="sw-section sw-chart-card">
                <h2>Storage added</h2>
                <p className="sw-muted">New screenshots, diff images and hosted Storybook files, per {s.period}. A file seen before is stored once.</p>
                <BarChart label={`Storage added per ${s.period}`} format={formatBytes}
                  bars={s.series.map((u) => ({ key: u.start, label: periodLabel(u.start, s.period), value: added(u) }))} />
              </section>

              <details className="sw-details">
                <summary>Show as a table</summary>
                <div className="sw-table-wrap">
                  <table className="sw-table sw-num">
                    <thead><tr><th>{s.period === 'day' ? 'Day' : s.period === 'week' ? 'Week' : 'Month'}</th><th>Builds</th><th>Snapshots</th><th>Screenshots stored</th><th>Diff images</th><th>Storybook files</th></tr></thead>
                    <tbody>
                      {[...s.series].reverse().map((u) => (
                        <tr key={u.start}>
                          <td>{periodLabel(u.start, s.period, true)}</td><td>{u.builds.toLocaleString()}</td><td>{u.snapshots.toLocaleString()}</td>
                          <td>{formatBytes(u.imageBytes)}</td><td>{formatBytes(u.diffBytes)}</td><td>{formatBytes(u.storybookBytes)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>

              <section>
                <h2 className="sw-subtitle">Branches, {range}</h2>
                {!s.branches.length ? <p className="sw-muted">No builds in this time.</p> : (
                  <div className="sw-table-wrap">
                    <table className="sw-table sw-num">
                      <thead><tr><th>Branch</th><th>Builds</th><th>Snapshots</th><th>Storage added</th><th>Share of snapshots</th></tr></thead>
                      <tbody>
                        {s.branches.map((b) => {
                          const share = sum((u) => u.snapshots) ? b.snapshots / sum((u) => u.snapshots) : 0;
                          return (
                            <tr key={b.branch}>
                              <td>{b.branch}</td>
                              <td>{b.builds.toLocaleString()}</td><td>{b.snapshots.toLocaleString()}</td><td>{formatBytes(added(b))}</td>
                              <td><span className="sw-share"><span style={{ width: `${share * 100}%` }} /></span>{Math.round(share * 100)}%</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
              <p className="sw-muted sw-small">Days are in UTC. Totals stay after old builds are cleaned up.</p>
            </div>
          )}
      </main>
    </Shell>
  );
}

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="sw-tile">
      <div className="sw-muted">{label}</div>
      <div className="value">{value}</div>
      {note && <div className="note">{note}</div>}
    </div>
  );
}
