import * as nodeModule from 'node:module';
import { readFileSync } from 'node:fs';
import type { Page } from 'playwright-core';
import type { A11yResult } from '@dejaview/core';

/** Elements kept per broken rule. The rest are counted in the review as "and more". */
export const MAX_NODES = 50;

let axeSource: string | null = null;
function axeScript(): string {
  axeSource ??= readFileSync(nodeModule.createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
  return axeSource;
}

/**
 * Check the loaded story with axe-core, the way Storybook's accessibility
 * add-on does: the same parameters (parameters.a11y: disable, test, context,
 * config, options), the same parts of the page left out, and the "region"
 * rule off. Returns undefined when the story turns the check off.
 *
 * `origin` is where the screenshot starts on the page, so each element's box
 * is in screenshot pixels.
 */
export async function checkAccessibility(
  page: Page, storyId: string, origin: { x: number; y: number }, size: { width: number; height: number }, timeoutMs: number,
): Promise<A11yResult | undefined> {
  if (!(await page.evaluate(() => 'axe' in window))) await page.addScriptTag({ content: axeScript() });
  const args = JSON.stringify({ storyId, origin, size, maxNodes: MAX_NODES });
  // Passed as source text: the TypeScript loader adds helpers to functions that do not exist in the page.
  const run = page.evaluate(`(${IN_PAGE})(${args})`) as Promise<{ todo: boolean; violations: A11yResult['violations'] } | null>;


  // After a timeout the page moves on, and the check fails: nobody is waiting for it then.
  run.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`took longer than ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
  });
  try {
    const result = await Promise.race([run, timeout]);
    if (!result) return undefined;
    return { violations: result.violations, ...(result.todo ? { todo: true } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

/** Runs in the story's page. Plain JavaScript. */
const IN_PAGE = `async ({ storyId, origin, size, maxNodes }) => {
  let params = {};
  try {
    const preview = window.__STORYBOOK_PREVIEW__;
    const story = preview && preview.storyStoreValue
      ? await preview.storyStoreValue.loadStory({ storyId })
      : preview && preview.currentRender && preview.currentRender.story;
    params = (story && story.parameters && story.parameters.a11y) || {};
  } catch (e) { /* an older Storybook: use the defaults */ }
  if (params.disable === true || params.test === 'off') return null;

  // The same context as Storybook's add-on: the page, without Storybook's own parts.
  const context = { include: document.body, exclude: ['.sb-wrapper', '#storybook-docs', '#storybook-highlights-root'] };
  const given = params.context;
  if (given !== undefined) {
    const isObject = typeof given === 'object' && given !== null && !Array.isArray(given);
    const hasInclude = isObject && given.include !== undefined;
    const hasExclude = isObject && given.exclude !== undefined;
    if (hasInclude) context.include = given.include;
    else if (!hasExclude) context.include = given;
    if (hasExclude) context.exclude = context.exclude.concat(given.exclude);
  }
  const config = params.config || {};
  const rules = [{ id: 'region', enabled: false }].concat(config.rules || []);
  let options = Object.assign({}, params.options || {});
  if (options.runOnly) {
    const off = {};
    for (const r of rules) if (r.id && r.enabled === false) off[r.id] = { enabled: false };
    for (const r of rules) if (r.id && r.enabled === true) delete off[r.id];
    options.rules = Object.assign(off, options.rules || {});
  }
  window.axe.reset();
  window.axe.configure(Object.assign({}, config, { rules }));
  options.resultTypes = ['violations'];
  const result = await window.axe.run(context, options);

  const selector = (t) => (Array.isArray(t) ? t.map(selector).join(' >>> ') : String(t));
  const boxOf = (target) => {
    // Only elements in this document: not inside frames or shadow roots.
    if (target.length !== 1 || typeof target[0] !== 'string') return undefined;
    let el = null;
    try { el = document.querySelector(target[0]); } catch (e) { return undefined; }
    if (!el) return undefined;
    const r = el.getBoundingClientRect();
    const x0 = Math.max(0, Math.floor(r.left + window.scrollX - origin.x));
    const y0 = Math.max(0, Math.floor(r.top + window.scrollY - origin.y));
    const x1 = Math.min(size.width, Math.ceil(r.right + window.scrollX - origin.x));
    const y1 = Math.min(size.height, Math.ceil(r.bottom + window.scrollY - origin.y));
    return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : undefined;
  };
  return {
    todo: params.test === 'todo',
    violations: result.violations.map((v) => ({
      rule: v.id,
      impact: v.impact || null,
      help: v.help,
      helpUrl: v.helpUrl,
      nodes: v.nodes.slice(0, maxNodes).map((n) => ({ target: selector(n.target), html: n.html.slice(0, 300), box: boxOf(n.target) })),
    })),
  };
}`;

/** Rule id used when axe-core could not check a story. Shown as an issue, so it is never silently skipped. */
export const CHECK_FAILED_RULE = 'dejaview-check-failed';

export function checkFailed(error: string): A11yResult {
  return {
    violations: [{
      rule: CHECK_FAILED_RULE,
      impact: null,
      help: `The accessibility check could not run: ${error}`,
      helpUrl: '',
      nodes: [{ target: '', html: '' }],
    }],
  };
}
