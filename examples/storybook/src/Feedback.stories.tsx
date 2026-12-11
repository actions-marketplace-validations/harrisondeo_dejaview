import type { Meta, StoryObj } from '@storybook/react-vite';
import { Alert, Spinner } from './Feedback';

const meta = { title: 'Components/Feedback' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const InfoAlert: Story = { render: () => <Alert tone="info" message="Your changes were saved." /> };
export const ErrorAlert: Story = { render: () => <Alert tone="error" message="Something went wrong. Try again." /> };
export const Loading: Story = { render: () => <Spinner /> };

/** Tagged no-snapshot: always skipped by the capture CLI. */
export const Playground: Story = {
  tags: ['no-snapshot'],
  render: () => <Alert tone="info" message="Not captured." />,
};
