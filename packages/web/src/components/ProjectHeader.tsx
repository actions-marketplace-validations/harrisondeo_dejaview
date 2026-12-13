import type { ReactNode } from 'react';
import { NavLink } from 'react-router';
import type { Project } from '../types.ts';

/** The project's name, and its Builds, Stats and Settings tabs, with optional controls at the right of the tabs. */
export function ProjectHeader({ id, project, actions }: { id: string; project: Project | undefined; actions?: ReactNode }) {
  return (
    <>
      <div className="sw-title-row">
        <h1 className="sw-title">{project?.name ?? 'Project'}</h1>
        {project?.repo && <span className="sw-muted">{project.repo} · default branch {project.defaultBranch}</span>}
      </div>
      <nav className="sw-pagetabs" aria-label="Project">
        <NavLink to={`/projects/${id}`} end>Builds</NavLink>
        <NavLink to={`/projects/${id}/stats`}>Stats</NavLink>
        <NavLink to={`/projects/${id}/settings`}>Settings</NavLink>
        {actions && <div className="actions">{actions}</div>}
      </nav>
    </>
  );
}
