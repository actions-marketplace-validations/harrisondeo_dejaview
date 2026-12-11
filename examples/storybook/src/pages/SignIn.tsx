import { Button } from '../Button';
import { Card } from '../Card';
import { Field, Input, Toggle } from '../Form';

export function SignInPage({ error }: { error?: string }) {
  return (
    <div className="ex-auth">
      <div className="ex-logo"><span className="ex-logo-mark" />Northwind</div>
      <Card title="Sign in to your account" width={360} footer={<span className="ex-muted">No account? <a>Start a free trial</a></span>}>
        <div className="ex-form one">
          {error && <div className="ex-inline-error">{error}</div>}
          <Field label="Email"><Input value="robin@northwind.example" type="email" /></Field>
          <Field label="Password"><Input value="hunter22" type="password" /></Field>
          <div className="ex-row"><Toggle label="Remember me" on /><a>Forgot password?</a></div>
          <Button label="Sign in" />
        </div>
      </Card>
    </div>
  );
}
