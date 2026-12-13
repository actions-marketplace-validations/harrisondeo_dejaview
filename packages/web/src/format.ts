const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 31_536_000], ['month', 2_592_000], ['week', 604_800], ['day', 86_400], ['hour', 3_600], ['minute', 60],
];

export function timeAgo(iso: string): string {
  const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return rtf.format(Math.round(seconds / size), unit);
  }
  return 'just now';
}

export const shortSha = (sha: string) => sha.slice(0, 7);

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** 1.2 MB, 340 KB. Powers of 1000, like disks and cloud bills. */
export function formatBytes(n: number): string {
  if (n < 1000) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1000;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v).toLocaleString()} ${units[i]}`;
}

/** 1,284 / 12.9K / 4.2M */
export function compactNumber(n: number): string {
  return n < 10_000 ? n.toLocaleString() : new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
}

/**
 * A link to a build's Storybook, opened at one story when `storyId` is given:
 * the copy Dejaview hosts, or else the address the build was uploaded with.
 */
export function storybookLink(build: { id: string; storybookHosted?: boolean; storybookUrl: string | null }, storyId?: string): string | null {
  const query = storyId ? `?path=${encodeURIComponent(`/story/${storyId}`).replace(/%2F/g, '/')}` : '';
  if (build.storybookHosted) return `/storybook/${build.id}${query}`;
  if (!build.storybookUrl) return null;
  if (!query) return build.storybookUrl;
  try {
    const url = new URL(build.storybookUrl);
    url.searchParams.set('path', `/story/${storyId}`);
    return url.toString();
  } catch {
    return build.storybookUrl;
  }
}
