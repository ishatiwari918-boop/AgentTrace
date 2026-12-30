# AgentTrace dashboard

React dashboard for AgentTrace: log in, create projects, browse traces with a span waterfall, see usage charts, and compare eval runs.

Built with React, TypeScript, Vite, React Router and Recharts.

## Run it locally

You need the API server running first (see the repository README), by default at `http://localhost:4000`.

```
npm install
npm run dev
```

Open http://localhost:5173.

To use a different API address, create a file named `.env.local` in this folder:

```
VITE_API_URL=https://your-api.example.com
```

The API only accepts requests from allowed origins. Set `CORS_ORIGINS` on the server (comma separated, default `http://localhost:5173`) to the address of the dashboard.

## Pages

- **Projects**: list and create projects. The API key is shown once, right after creation.
- **Overview**: traces, errors, latency (p50 and p95), tokens and cost per day.
- **Traces**: newest first, filter by status or name, load more.
- **Trace detail**: span waterfall; click a span to see input, output, model, tokens and cost.
- **Evals**: eval runs, per-item results, and a compare view with a pass or fail verdict.

## Notes

- The dashboard signs in with a login token (valid 7 days), kept in the browser's local storage. API keys (`at_...`) are only for the SDK.
- The dashboard only reads data. Traces and eval runs are sent by the SDK.