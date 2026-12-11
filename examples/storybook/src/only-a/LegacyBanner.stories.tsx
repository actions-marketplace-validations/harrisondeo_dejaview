import type { Meta, StoryObj } from '@storybook/react-vite';
import { Alert } from '../Feedback';

/** Only in variant a, so building variant b shows it as a removed story. */
const meta = { title: 'Components/LegacyBanner' } satisfies Meta;
export default meta;

export const Default: StoryObj<typeof meta> = {
  render: () => <Alert tone="info" message="This banner is being retired." />,
};
