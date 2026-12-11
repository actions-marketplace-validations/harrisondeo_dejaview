import type { ReactNode } from 'react';

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="ex-field">
      <span className="ex-label">{label}</span>
      {children}
      {hint && <span className="ex-hint">{hint}</span>}
    </label>
  );
}

export function Input(props: { value?: string; placeholder?: string; type?: string }) {
  return <input className="ex-input" type={props.type ?? 'text'} defaultValue={props.value} placeholder={props.placeholder} />;
}

export function Toggle({ label, on }: { label: string; on?: boolean }) {
  return (
    <label className="ex-toggle">
      <span className={`ex-switch${on ? ' on' : ''}`} aria-hidden="true"><span /></span>
      {label}
    </label>
  );
}

export function Avatar({ name, size = 32 }: { name: string; size?: number }) {
  const initials = name.split(' ').map((p) => p[0]).join('').slice(0, 2);
  return <span className="ex-avatar" style={{ width: size, height: size, fontSize: size * 0.38 }}>{initials}</span>;
}
