import { Button } from '../Button';
import { Card } from '../Card';
import { Badge } from '../Feedback';

const plans = [
  { name: 'Starter', price: '£0', blurb: 'For trying things out.', features: ['1 store', '100 orders a month', 'Email support'] },
  { name: 'Growth', price: '£49', blurb: 'For growing teams.', features: ['3 stores', 'Unlimited orders', 'Reports and exports', 'Priority support'], featured: true },
  { name: 'Scale', price: '£199', blurb: 'For high volume.', features: ['Unlimited stores', 'Single sign-on', 'Audit log', 'Named account manager'] },
];

const faqs = [
  ['Can I change plans later?', 'Yes. Upgrades apply straight away; downgrades apply at the next billing date.'],
  ['Do you offer annual billing?', 'Annual plans get two months free. Switch in Settings at any time.'],
  ['Is there a setup fee?', 'No. Every plan includes onboarding help at no extra cost.'],
  ['What happens to my data if I cancel?', 'You can export everything for 30 days after cancelling.'],
];

/** A long marketing page: more than one screen tall, so it tests full-page capture. */
export function PricingPage() {
  return (
    <div className="ex-marketing">
      <header className="ex-topnav">
        <div className="ex-logo"><span className="ex-logo-mark" />Northwind</div>
        <nav><a>Product</a><a>Pricing</a><a>Customers</a></nav>
        <Button label="Sign in" variant="secondary" size="small" />
      </header>
      <section className="ex-hero">
        <h1>Simple pricing that grows with you</h1>
        <p className="ex-muted">Start free. Upgrade when you need more stores, reports or support.</p>
        <Button label="Start free trial" />
      </section>
      <section className="ex-plans">
        {plans.map((p) => (
          <Card key={p.name} title={p.name} footer={<Button label={p.featured ? 'Choose Growth' : `Choose ${p.name}`} variant={p.featured ? 'primary' : 'secondary'} />}>
            {p.featured && <div style={{ marginBottom: 8 }}><Badge label="Most popular" /></div>}
            <div className="ex-price">{p.price}<span className="ex-muted"> / month</span></div>
            <p className="ex-muted">{p.blurb}</p>
            <ul className="ex-list">{p.features.map((f) => <li key={f}>{f}</li>)}</ul>
          </Card>
        ))}
      </section>
      <section className="ex-faq">
        <h2>Questions</h2>
        {faqs.map(([q, a]) => (
          <div key={q} className="ex-faq-item"><h3>{q}</h3><p className="ex-muted">{a}</p></div>
        ))}
      </section>
      <footer className="ex-footer">© 2024 Northwind Traders · Privacy · Terms</footer>
    </div>
  );
}
