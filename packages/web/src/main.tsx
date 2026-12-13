import { StrictMode } from 'react';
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
import { EmptyState } from './components/ui.tsx';
import { Shell } from './components/Shell.tsx';

function NotFound() {
  return <Shell><EmptyState title="Page not found">Check the link, or go back to the projects list.</EmptyState></Shell>;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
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
  </StrictMode>,
);
