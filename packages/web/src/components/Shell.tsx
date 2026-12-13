import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useApi } from '../api.ts';
import type { Me } from '../types.ts';
import { Icon } from './ui.tsx';

const MeContext = createContext<Me | undefined>(undefined);
export const useMe = () => useContext(MeContext);

export interface Crumb { label: ReactNode; to?: string }

function currentTheme(): 'light' | 'dark' {
  const set = document.documentElement.dataset.theme;
  if (set === 'light' || set === 'dark') return set;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function ThemeToggle() {
  const [theme, setTheme] = useState(currentTheme);
  const flip = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('sw-theme', next); } catch { /* private mode */ }
    setTheme(next);
  };
  return (
    <button className="sw-button ghost icon" onClick={flip} title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`} aria-label="Switch colour mode">
      <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
    </button>
  );
}

function UserMenu({ me }: { me: Me }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [open]);
  const signOut = async () => {
    await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'x-dejaview': '1' } });
    location.href = '/';
  };
  const initials = (me.name ?? me.login).split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase();
  return (
    <div className="sw-usermenu">
      <button className="sw-avatar-button" onClick={(e) => { e.stopPropagation(); setOpen(!open); }} aria-haspopup="menu" aria-expanded={open} title={me.login}>
        {me.avatarUrl ? <img src={me.avatarUrl} alt="" /> : <span>{initials}</span>}
      </button>
      {open && (
        <div className="sw-menu" role="menu">
          <div className="who"><strong>{me.name ?? me.login}</strong><span className="sw-muted">@{me.login}{me.auth === 'dev' ? ' · dev sign-in' : ''}</span></div>
          <button role="menuitem" onClick={signOut}>Sign out</button>
        </div>
      )}
    </div>
  );
}

export function Shell({ crumbs = [], actions, children }: { crumbs?: Crumb[]; actions?: ReactNode; children: ReactNode }) {
  const me = useApi<Me>('/me');
  return (
    <MeContext.Provider value={me.data}>
      <div className="sw-app">
        <header className="sw-topbar">
          <Link to="/" className="sw-brand"><Icon name="logo" /><span>Dejaview</span></Link>
          <nav className="sw-crumbs" aria-label="Breadcrumb">
            {crumbs.map((c, i) => (
              <span key={i} className="crumb">
                <span className="sep">/</span>
                {c.to ? <Link to={c.to}>{c.label}</Link> : <strong>{c.label}</strong>}
              </span>
            ))}
          </nav>
          <div className="spacer" />
          {actions}
          <ThemeToggle />
          {me.data && <UserMenu me={me.data} />}
        </header>
        {children}
      </div>
    </MeContext.Provider>
  );
}

