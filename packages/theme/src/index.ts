import { readFileSync } from 'node:fs';

/** The shared stylesheet: design tokens (light and dark) and base components. */
export const themeCss = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

export { icons } from './icons.ts';
