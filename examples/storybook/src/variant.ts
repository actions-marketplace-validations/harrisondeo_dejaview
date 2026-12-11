/**
 * Build with STORYBOOK_VT_VARIANT=b to make a few deliberate visual changes,
 * so the visual test flow has something to find.
 */
export const variant = import.meta.env.STORYBOOK_VT_VARIANT === 'b' ? 'b' : 'a';
export const isChanged = variant === 'b';
