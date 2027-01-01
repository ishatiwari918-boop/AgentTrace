import { useEffect, useState } from "react";
import { Link, Navigate, Route, Routes } from "react-router-dom";
import { clearToken, getMe, getToken } from "./api";
import type { User } from "./api";
import AuthPage from "./AuthPage";
import ProjectsPage from "./ProjectsPage";
import OverviewPage from "./OverviewPage";
import ProjectPage from "./ProjectPage";
import TracePage from "./TracePage";
import EvalsPage from "./EvalsPage";
import EvalRunPage from "./EvalRunPage";
import ComparePage from "./ComparePage";

export default function App() {
  // undefined = still checking, null = not logged in
  const [user, setUser] = useState<User | null | undefined>(() =>
    getToken() ? undefined : null,
  );

  useEffect(() => {
    if (!getToken()) return;
    getMe()
      .then(setUser)
      .catch(() => {
        clearToken();
        setUser(null);
      });
  }, []);

  function logout() {
    clearToken();
    setUser(null);
  }

  if (user === undefined) return <p className="center muted">Loading...</p>;
  if (user === null) return <AuthPage onLoggedIn={setUser} />;

  return (
    <div className="page">
      <header className="topbar">
        <Link to="/" className="brand">
          AgentTrace
        </Link>
        <span>
          {user.email} <button onClick={logout}>Log out</button>
        </span>
      </header>
      <Routes>
        <Route path="/" element={<ProjectsPage />} />
        <Route path="/projects/:id" element={<OverviewPage />} />
        <Route path="/projects/:id/traces" element={<ProjectPage />} />
        <Route path="/projects/:id/traces/:traceId" element={<TracePage />} />
        <Route path="/projects/:id/evals" element={<EvalsPage />} />
        <Route path="/projects/:id/evals/compare" element={<ComparePage />} />
        <Route path="/projects/:id/evals/:runId" element={<EvalRunPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </div>
  );
}