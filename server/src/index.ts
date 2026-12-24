import { createApp } from "./app";
import { INGEST_MODE } from "./ingest";

const app = createApp();

const port = Number(process.env.PORT) || 4000;
const server = app.listen(port);

server.on("listening", () => {
  console.log(`AgentTrace server on :${port} (ingest mode: ${INGEST_MODE})`);
});

server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${port} is already in use. Stop the other server first.`);
  } else {
    console.error("Server error:", err.message);
  }
  process.exit(1);
});