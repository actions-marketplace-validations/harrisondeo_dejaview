import type { Meta, StoryObj } from '@storybook/react-vite';
import { Badge } from '../Feedback';

const meta = { title: 'Components/Badge', component: Badge } satisfies Meta<typeof Badge>;
export default meta;

export const Default: StoryObj<typeof meta> = { args: { label: 'New' } };
