import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { Link } from "react-router-dom";
import { createProject, listProjects } from "./api";
import type { Project } from "./api";

export default function ProjectsPage() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [newKey, setNewKey] = useState<{ name: string; key: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    listProjects()
      .then((r) => setProjects(r.projects))
      .catch((e) => setError(e instanceof Error ? e.message : "Could not load projects"));
  }, [refresh]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setError("");
    setCreating(true);
    try {
      const res = await createProject(name.trim());
      setNewKey({ name: res.project.name, key: res.api_key });
      setCopied(false);
      setName("");
      setRefresh((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create project");
    } finally {
      setCreating(false);
    }
  }

  function copyKey() {
    if (!newKey) return;
    navigator.clipboard.writeText(newKey.key).then(() => setCopied(true));
  }

  return (
    <div>
      <h2>Projects</h2>

      {newKey && (
        <div className="key-box">
          <strong>Project "{newKey.name}" created.</strong>
          <p>Copy this API key now. It is shown only once and cannot be recovered.</p>
          <code>{newKey.key}</code>
          <div className="actions">
            <button onClick={copyKey}>{copied ? "Copied" : "Copy key"}</button>
            <button className="secondary" onClick={() => setNewKey(null)}>
              I saved it
            </button>
          </div>
        </div>
      )}

      <form className="inline-form" onSubmit={handleCreate}>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="New project name"
          maxLength={100}
          required
        />
        <button type="submit" disabled={creating}>
          {creating ? "Creating..." : "Create project"}
        </button>
      </form>

      {error && <div className="error">{error}</div>}

      {projects === null && !error && <p className="muted">Loading...</p>}
      {projects !== null && projects.length === 0 && (
        <p className="muted">No projects yet. Create your first one above.</p>
      )}
      {projects?.map((p) => (
        <Link key={p.id} to={`/projects/${p.id}`} className="row-card">
          <strong>{p.name}</strong>
          <span className="muted">
            {p.active_keys} active {p.active_keys === 1 ? "key" : "keys"} · created{" "}
            {new Date(p.created_at).toLocaleDateString()}
          </span>
        </Link>
      ))}
    </div>
  );
}