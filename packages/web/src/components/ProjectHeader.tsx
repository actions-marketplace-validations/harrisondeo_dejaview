import { NavLink } from 'react-router';
import type { Project } from '../types.ts';

/** The project's name, and its Builds and Settings tabs. */
export function ProjectHeader({ id, project }: { id: string; project: Project | undefined }) {
  return (
    <>
      <div className="sw-title-row">
        <h1 className="sw-title">{project?.name ?? 'Project'}</h1>
        {project?.repo && <span className="sw-muted">{project.repo} · default branch {project.defaultBranch}</span>}
      </div>
      <nav className="sw-pagetabs" aria-label="Project">
        <NavLink to={`/projects/${id}`} end>Builds</NavLink>
        <NavLink to={`/projects/${id}/settings`}>Settings</NavLink>
      </nav>
    </>
  );
}
