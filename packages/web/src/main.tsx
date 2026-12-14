import { StrictMode, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router';
import '@fontsource-variable/space-grotesk';
import '@fontsource-variable/jetbrains-mono';
import '@dejaview/theme/theme.css';
import './app.css';
import { BuildsPage } from './pages/Builds.tsx';
import { ProjectSettingsPage } from './pages/ProjectSettings.tsx';
import { NewProjectPage } from './pages/NewProject.tsx';
import { ProjectsPage } from './pages/Projects.tsx';
import { StatsPage } from './pages/Stats.tsx';
import { ReviewPage } from './pages/Review.tsx';
import { EmptyState, Spinner } from './components/ui.tsx';
import { LandingPage } from './pages/Landing.tsx';
import { SIGNED_OUT_EVENT } from './api.ts';
import { Shell } from './components/Shell.tsx';

function NotFound() {
  return <Shell><EmptyState title="Page not found">Check the link, or go back to the projects list.</EmptyState></Shell>;
}

/** Shows the landing page to signed-out visitors instead of the app. */
function AuthGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<'checking' | 'in' | 'out'>('checking');
  useEffect(() => {
    const out = () => setState('out');
    window.addEventListener(SIGNED_OUT_EVENT, out);
    fetch('/api/me', { credentials: 'same-origin', headers: { 'x-dejaview': '1' } }).then(
      (r) => setState(r.status === 401 ? 'out' : 'in'),
      () => setState('in'), // Let the pages show the network error.
    );
    return () => window.removeEventListener(SIGNED_OUT_EVENT, out);
  }, []);
  if (state === 'checking') return <div className="sw-app"><Spinner /></div>;
  if (state === 'out') return <LandingPage />;
  return <>{children}</>;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthGate>
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<ProjectsPage />} />
        <Route path="/projects/new" element={<NewProjectPage />} />
        <Route path="/projects/:id" element={<BuildsPage />} />
        <Route path="/projects/:id/stats" element={<StatsPage />} />
        <Route path="/projects/:id/settings" element={<ProjectSettingsPage />} />
        <Route path="/builds/:id" element={<ReviewPage />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </BrowserRouter>
    </AuthGate>
  </StrictMode>,
);
