import type { StorybookConfig } from '@storybook/react-vite';

// STORYBOOK_VT_VARIANT=b makes deliberate visual changes (see src/variant.ts),
// adds the stories in src/only-b (new) and drops those in src/only-a (removed).
const variant = process.env.STORYBOOK_VT_VARIANT === 'b' ? 'b' : 'a';

const config: StorybookConfig = {
  stories: ['../src/*.stories.tsx', `../src/only-${variant}/*.stories.tsx`],
  framework: { name: '@storybook/react-vite', options: {} },
  core: { disableTelemetry: true },
};

export default config;
