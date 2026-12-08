// Runs two backend processes in one container (performance report C22):
//   main     SERVICE_ROLE=all       PORT (5000), METRICS_PORT (9464): API, Socket.IO, assistant, and /r/ as before
//   redirect SERVICE_ROLE=redirect  REDIRECT_PORT (5001), REDIRECT_METRICS_PORT (9468): /r/ only
// Nginx sends /r/ to the redirect process and the rest to the main one.
//
// Why one container and not two: both processes share the container's CPU limit, so whichever is busy can use what
// the other leaves idle. Two containers with fixed halves halved capacity on the benchmark laptop (C17, split A).
// One Node process runs JavaScript on about one core, so two processes can use a 2-CPU budget that one cannot.
//
// If either process exits, the other is stopped and the launcher exits with its code, so the container restarts.
import { fork } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const server = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server.js");
const roles = [
  { name: "main", env: { SERVICE_ROLE: "all" } },
  {
    name: "redirect",
    env: {
      SERVICE_ROLE: "redirect",
      PORT: process.env.REDIRECT_PORT || "5001",
      METRICS_PORT: process.env.REDIRECT_METRICS_PORT || "9468",
      OTEL_SERVICE_NAME: process.env.REDIRECT_OTEL_SERVICE_NAME || "pburls-redirect",
      ...(process.env.REDIRECT_NODE_OPTIONS ? { NODE_OPTIONS: process.env.REDIRECT_NODE_OPTIONS } : {}),
    },
  },
];

const children = roles.map(({ name, env }) => {
  const child = fork(server, [], { env: { ...process.env, ...env }, stdio: "inherit" });
  child.on("exit", (code, signal) => {
    if (stopping) return;
    console.error(`Backend ${name} process exited (${signal || code}); stopping the container`);
    stop("SIGTERM", code ?? 1);
  });
  return child;
});

let stopping = false;
function stop(signal, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  let running = children.length;
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) running -= 1;
    else child.once("exit", () => { if (--running === 0) process.exit(exitCode); });
  }
  if (running === 0) process.exit(exitCode);
  setTimeout(() => process.exit(exitCode || 1), 28000).unref(); // each process gives up after 25 s itself
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
