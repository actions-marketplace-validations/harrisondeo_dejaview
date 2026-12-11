import { Button } from '../Button';
import { Card } from '../Card';
import { Alert } from '../Feedback';
import { AppShell, Status, Table } from '../Layout';

const stats = [
  { label: 'Revenue', value: '£48,210', change: '+12.4% vs last month' },
  { label: 'Orders', value: '1,284', change: '+3.1% vs last month' },
  { label: 'Refunds', value: '£1,920', change: '-0.8% vs last month' },
];

const orders = [
  ['#10482', 'Avery Clarke', '12 Mar 2024', <Status tone="good">Paid</Status>, '£320.00'],
  ['#10481', 'Jordan Patel', '12 Mar 2024', <Status tone="warn">Pending</Status>, '£86.50'],
  ['#10480', 'Sam Okafor', '11 Mar 2024', <Status tone="good">Paid</Status>, '£1,240.00'],
  ['#10479', 'Riley Morgan', '11 Mar 2024', <Status tone="bad">Refunded</Status>, '£42.00'],
  ['#10478', 'Casey Lin', '10 Mar 2024', <Status tone="good">Paid</Status>, '£510.75'],
];

export function DashboardPage() {
  return (
    <AppShell active="Overview" title="Overview" actions={<Button label="New order" size="small" />}>
      <Alert tone="info" message="Your March report is ready to download." width="auto" />
      <div className="ex-grid-3">
        {stats.map((s) => (
          <Card key={s.label} title={s.label} width="auto">
            <div className="ex-stat">{s.value}</div>
            <div className="ex-muted">{s.change}</div>
          </Card>
        ))}
      </div>
      <section>
        <div className="ex-section-head"><h2>Recent orders</h2><Button label="View all" variant="secondary" size="small" /></div>
        <Table columns={['Order', 'Customer', 'Date', 'Status', 'Total']} rows={orders} />
      </section>
    </AppShell>
  );
}
