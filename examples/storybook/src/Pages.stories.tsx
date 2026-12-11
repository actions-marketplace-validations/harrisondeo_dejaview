import type { Meta, StoryObj } from '@storybook/react-vite';
import { DashboardPage } from './pages/Dashboard';
import { PricingPage } from './pages/Pricing';
import { SettingsPage } from './pages/Settings';
import { SignInPage } from './pages/SignIn';

/**
 * Full-page compositions. The fullscreen layout tells Snapwise to capture the
 * whole page, including anything below the fold.
 */
const meta = {
  title: 'Pages',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Dashboard: Story = { render: () => <DashboardPage /> };
export const Settings: Story = { render: () => <SettingsPage /> };
export const SignIn: Story = { render: () => <SignInPage /> };
export const SignInError: Story = { render: () => <SignInPage error="That email and password do not match." /> };
export const Pricing: Story = { render: () => <PricingPage /> };
