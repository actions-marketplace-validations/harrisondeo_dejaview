import { Button } from '../Button';
import { Card } from '../Card';
import { Avatar, Field, Input, Toggle } from '../Form';
import { AppShell } from '../Layout';

export function SettingsPage() {
  return (
    <AppShell active="Settings" title="Settings">
      <Card title="Profile" width="auto" footer={<div className="ex-actions"><Button label="Cancel" variant="secondary" /><Button label="Save changes" /></div>}>
        <div className="ex-profile"><Avatar name="Robin Shaw" size={56} /><Button label="Change photo" variant="secondary" size="small" /></div>
        <div className="ex-form">
          <Field label="Full name"><Input value="Robin Shaw" /></Field>
          <Field label="Email" hint="We send receipts and alerts here."><Input value="robin@northwind.example" type="email" /></Field>
          <Field label="Company"><Input value="Northwind Traders" /></Field>
          <Field label="Role"><Input value="Operations lead" /></Field>
        </div>
      </Card>
      <Card title="Notifications" width="auto">
        <div className="ex-stack">
          <Toggle label="Email me when an order is refunded" on />
          <Toggle label="Weekly summary every Monday" on />
          <Toggle label="Product news and tips" />
        </div>
      </Card>
      <Card title="Danger zone" width="auto">
        <div className="ex-danger">
          <span className="ex-muted">Deleting the workspace removes all orders and reports. This cannot be undone.</span>
          <Button label="Delete workspace" variant="danger" />
        </div>
      </Card>
    </AppShell>
  );
}
