import { Link, NavLink } from "react-router-dom";

export default function ProjectNav({ id }: { id: string }) {
  const cls = ({ isActive }: { isActive: boolean }) => "tab" + (isActive ? " active" : "");
  return (
    <div>
      <p>
        <Link to="/" className="muted">
          &larr; Projects
        </Link>
      </p>
      <div className="tabs">
        <NavLink to={`/projects/${id}`} end className={cls}>
          Overview
        </NavLink>
        <NavLink to={`/projects/${id}/traces`} className={cls}>
          Traces
        </NavLink>
        <NavLink to={`/projects/${id}/evals`} className={cls}>
          Evals
        </NavLink>
      </div>
    </div>
  );
}