import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button } from './Button';
import { Card } from './Card';

const meta = { title: 'Components/Card', component: Card } satisfies Meta<typeof Card>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { title: 'Weekly report', children: 'Your team closed 14 issues this week.' },
};

export const WithFooter: Story = {
  args: {
    title: 'Invite teammates',
    children: 'Work together on reviews and approvals.',
    footer: <Button label="Send invite" size="small" />,
  },
};

/** Shows today's date: the capture CLI fixes the clock, so this stays stable. */
export const WithDate: Story = {
  args: {
    title: 'Last updated',
    children: new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }),
  },
};
