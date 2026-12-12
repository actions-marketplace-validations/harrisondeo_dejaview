import type { Page } from 'playwright-core';
import type { StoryError } from '@snapwise/core';

/** Errors kept per snapshot. A story that throws in a loop would otherwise send thousands. */
export const MAX_ERRORS = 50;
const MAX_MESSAGE = 500;
const MAX_DETAIL = 1000;

/** Chrome logs this for every failed request; the request itself is reported instead. */
const RESOURCE_LOG = /^Failed to load resource\b/;
/** Stories run with a fixed clock. Its timers log what they throw, instead of throwing it. */
const CLOCK_TIMER = /\bClockController\._/;

/**
 * Collects errors on a page while a story loads: uncaught errors, console
 * errors and failed requests. Call `reset` before each story and `take`
 * after its screenshot.
 *
 * The Storybook address is taken out of messages and URLs, so the same error
 * reads the same in every build (a local Storybook gets a new port each time).
 */
export function watchErrors(page: Page, baseUrl: string): { reset(): void; take(): StoryError[] } {
  let errors: StoryError[] = [];
  const origin = new URL(baseUrl).origin;
  const clean = (text: string, max: number) => text.split(origin).join('').trim().slice(0, max);
  const add = (type: StoryError['type'], message: string, detail?: string) => {
    const m = clean(message, MAX_MESSAGE);
    if (!m || errors.length >= MAX_ERRORS || errors.some((e) => e.type === type && e.message === m)) return;
    const d = detail ? clean(detail, MAX_DETAIL) : '';
    errors.push({ type, message: m, ...(d ? { detail: d } : {}) });
  };

  page.on('pageerror', (err) => {
    // The stack's first line repeats the message.
    add('uncaught-error', `${err.name || 'Error'}: ${err.message.split('\n')[0]}`, err.stack?.split('\n').slice(1).join('\n'));
  });
  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() !== 'error' || RESOURCE_LOG.test(text)) return;
    // Only the first line is the message: a stack after it changes from build to build.
    const [first, ...rest] = text.split('\n');
    if (CLOCK_TIMER.test(text)) {
      add('uncaught-error', first, rest.filter((line) => !/ClockController\.|<anonymous>/.test(line)).join('\n'));
      return;
    }
    const at = msg.location();
    add('console-error', first, [rest.join('\n'), at.url ? `at ${at.url}:${at.lineNumber + 1}` : ''].filter(Boolean).join('\n'));
  });
  page.on('requestfailed', (req) => {
    const reason = req.failure()?.errorText ?? 'failed';
    // Requests stopped by moving to the next story, not real failures.
    if (reason === 'net::ERR_ABORTED') return;
    add('request-failed', req.url(), reason);
  });
  page.on('response', (res) => {
    if (res.status() >= 400) add('request-failed', res.url(), `HTTP ${res.status()} ${res.statusText()}`.trim());
  });

  return {
    reset: () => { errors = []; },
    take: () => { const out = errors; errors = []; return out; },
  };
}
