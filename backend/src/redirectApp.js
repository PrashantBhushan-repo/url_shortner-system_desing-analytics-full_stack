// The app of a redirect-only process (SERVICE_ROLE=redirect, performance report C22): GET /r/:shortCode plus the
// health checks, nothing else. No API routes, no Socket.IO, no assistant. Nginx sends /r/ here and everything else
// to the main process, so a burst of dashboard or analytics work cannot take the CPU that redirects need.
import express from "express";
import { registerRedirectRoute } from "./routes/redirect.route.js";
import { errorHandler } from "./middlewares/error.middleware.js";
import { notFoundHandler } from "./middlewares/notFound.middleware.js";
import { metricsMiddleware } from "./middlewares/metrics.middleware.js";
import { config } from "./config/config.js";
import prisma from "./config/prismaClient.js";
import { getRedisClient, isRedisReady } from "./config/redisClient.js";
import { checkReadiness } from "./utils/readiness.js";

const app = express();
app.set("trust proxy", config.trustProxy);
app.use(metricsMiddleware);
registerRedirectRoute(app);

app.get("/health", (_req, res) => {
  res.status(200).json({ success: true, message: "PBUrls redirect process is running", timestamp: new Date().toISOString() });
});
app.get("/ready", async (_req, res) => {
  const ready = await checkReadiness({
    database: () => prisma.$queryRaw`SELECT 1`,
    redis: async () => {
      if (!isRedisReady()) throw new Error("Redis not ready");
      await getRedisClient().ping();
    },
  });
  res.status(ready ? 200 : 503).json({ ready });
});

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
