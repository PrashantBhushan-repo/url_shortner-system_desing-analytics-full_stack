import { shutdownTelemetry } from "./otel.js";
import { config } from "./src/config/config.js";
import { initRedis, closeRedisConnection } from "./src/config/redisClient.js";
import { initSocket } from "./src/config/socket.js";
import { fork } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
import { startMetricsServer } from "./src/telemetry/metrics.js";
import { flushClickBuffer } from "./src/queues/clickQueue.js";
import { startRedirectMemoryCache, stopRedirectMemoryCache } from "./src/services/redirectMemoryCache.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const workerPath = path.join(__dirname, "worker", "index.js");
// SERVICE_ROLE (C22): "all" (default) serves everything; "redirect" serves only /r/ and health checks, without
// Socket.IO, the assistant or a child worker (see scripts/start-roles.mjs, which runs one of each).
const role = process.env.SERVICE_ROLE || "all";
if (!["all", "redirect"].includes(role)) {
  console.error(`SERVICE_ROLE must be "all" or "redirect", not "${role}"`);
  process.exit(1);
}

const startServer = async () => {
  const metricsServer = startMetricsServer(Number(process.env.METRICS_PORT || 9464));
  await initRedis();
  // Hot redirects served from this process's memory once its invalidation channel is subscribed (C19).
  startRedirectMemoryCache();

  // Fork worker process so it runs in a separate process automatically
  let workerProcess = null;
  if (role === "all" && process.env.DISABLE_CHILD_WORKER !== "true") {
    console.log("Starting background ingestion worker process...");
    workerProcess = fork(workerPath, [], {
      env: { ...process.env, IS_CHILD_WORKER: "true" },
      stdio: "inherit"
    });

    workerProcess.on("error", (err) => {
      console.error("Worker process error:", err);
    });
  }

  const { default: app } = await import(role === "redirect" ? "./src/redirectApp.js" : "./src/app.js");
  const closeAssistantGateway = role === "redirect" ? () => {} : (await import('./src/assistant/index.js')).closeAssistantGateway;

  const server = app.listen(config.port, () => {
    console.log(`Server running on port ${config.port}${role === "redirect" ? " (redirects only)" : ""}`);
  });

  const io = role === "redirect" ? null : initSocket(server);

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `Port ${config.port} is already in use. Stop the other process or change PORT in .env.`,
      );
      console.error(`On Windows: netstat -ano | findstr :${config.port}  then  taskkill /PID <pid> /F`);
    } else {
      console.error("Server error:", err);
    }
    if (workerProcess) workerProcess.kill("SIGTERM");
    metricsServer.close();
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => process.exit(1), 25000).unref();
    console.log(`${signal} received, shutting down gracefully`);
    if (workerProcess) workerProcess.kill("SIGTERM");
    io?.close();
    server.close(async () => {
      // Queue the clicks still collected in memory (C10) before closing connections, so a normal shutdown loses none.
      await flushClickBuffer().catch((err) => console.error("Click buffer flush failed:", err.message));
      closeAssistantGateway();
      await stopRedirectMemoryCache();
      await closeRedisConnection();
      await shutdownTelemetry();
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
};

process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
  process.exit(1);
});

startServer();
