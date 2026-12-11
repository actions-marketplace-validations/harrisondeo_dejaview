import type { ReactNode } from 'react';
import { Avatar } from './Form';

const NAV = ['Overview', 'Orders', 'Customers', 'Reports', 'Settings'];

/** The app frame used by the page compositions: side navigation, top bar, content. */
export function AppShell({ active, title, actions, children }: { active: string; title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="ex-shell">
      <aside className="ex-nav">
        <div className="ex-logo"><span className="ex-logo-mark" />Northwind</div>
        <nav>
          {NAV.map((item) => (
            <a key={item} className={item === active ? 'active' : undefined}>{item}</a>
          ))}
        </nav>
      </aside>
      <div className="ex-content">
        <header className="ex-header">
          <h1>{title}</h1>
          <div className="ex-header-actions">{actions}<Avatar name="Robin Shaw" /></div>
        </header>
        <main className="ex-main">{children}</main>
      </div>
    </div>
  );
}

export function Table({ columns, rows }: { columns: string[]; rows: ReactNode[][] }) {
  return (
    <div className="ex-table-wrap">
      <table className="ex-table">
        <thead><tr>{columns.map((c) => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}>{r.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

export function Status({ tone, children }: { tone: 'good' | 'warn' | 'bad'; children: ReactNode }) {
  return <span className={`ex-status ${tone}`}>{children}</span>;
}
