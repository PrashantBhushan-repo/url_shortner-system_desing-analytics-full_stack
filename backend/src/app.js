import express from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";

import urlRoutes from "./routes/url.routes.js";
import authRoutes from "./routes/auth.routes.js";
import securityRoutes from "./routes/security.routes.js";
import analyticsRoutes from "./routes/analytics.routes.js";
import apiKeyRoutes from "./routes/apiKey.routes.js";
import webhookRoutes from "./routes/webhook.routes.js";
import teamRoutes from "./routes/team.routes.js";
import domainRoutes from "./routes/domain.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import subscriptionRoutes from "./routes/subscription.routes.js";
import paymentsRoutes from "./routes/payments.routes.js";
import mcpRoutes from "./routes/mcp.routes.js";
import assistantRoutes from "./routes/assistant.routes.js";
import { assistantGateway } from './assistant/index.js';
import trackingRoutes from './routes/tracking.routes.js';
import sitesRoutes from './routes/sites.routes.js';
import { handleWebhook as handleRazorpayWebhook } from "./controllers/payments.controller.js";
import { listPlansPublic } from "./controllers/subscription.controller.js";

import { registerRedirectRoute } from "./routes/redirect.route.js";
import { errorHandler } from "./middlewares/error.middleware.js";
import { notFoundHandler } from "./middlewares/notFound.middleware.js";
import { config } from "./config/config.js";
import prisma from './config/prismaClient.js';
import { getRedisClient, isRedisReady } from './config/redisClient.js';
import { checkReadiness } from './utils/readiness.js';
import { metricsMiddleware } from "./middlewares/metrics.middleware.js";
import { requestScopeMiddleware } from "./utils/requestScope.js";

const app = express();

app.set("trust proxy", config.trustProxy);
app.use(metricsMiddleware);
// Redirects first (C18): they skip all the API middleware below. REDIRECT_FAST_PATH=false keeps the old position
// (after every API route), only to measure the difference.
const redirectFastPath = process.env.REDIRECT_FAST_PATH !== "false";
if (redirectFastPath) registerRedirectRoute(app);
// One memo per request (plan lookups read once per request, never shared between requests): C16.
app.use(requestScopeMiddleware);

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);
// Origin-bound signed tokens protect this cookieless cross-origin collector.
app.use('/api/tracking', trackingRoutes);
app.use(
  cors({
    origin: config.clientUrl,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);
app.post("/api/payments/webhook", express.raw({ type: "application/json" }), handleRazorpayWebhook);
// Own parser/size limit must run before the application's general JSON parser.
app.use('/api/assistant/v2', assistantGateway);
app.use(express.json());
app.use(cookieParser());
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  next();
});

app.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "PBUrls API is running",
    timestamp: new Date().toISOString(),
  });
});

app.get('/ready', async (req, res) => {
  const ready = await checkReadiness({
    database: () => prisma.$queryRaw`SELECT 1`,
    redis: async () => {
      if (!isRedisReady()) throw new Error('Redis not ready');
      await getRedisClient().ping();
    },
  });
  res.status(ready ? 200 : 503).json({ ready });
});

app.get("/metrics", async (req, res) => {
  const { metricsRegistry } = await import("./telemetry/metrics.js");
  res.set("Content-Type", metricsRegistry.contentType);
  res.send(await metricsRegistry.metrics());
});

app.get("/api/plans", listPlansPublic);
app.use("/api/urls", urlRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/security", securityRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/api-keys", apiKeyRoutes);
app.use("/api/webhooks", webhookRoutes);
app.use("/api/teams", teamRoutes);
app.use("/api/domains", domainRoutes);
app.use('/api/sites', sitesRoutes); // needs express.json(), so it must stay below it
app.use("/api/admin", adminRoutes);
app.use("/api/subscription", subscriptionRoutes);
app.use("/api/payments", paymentsRoutes);
app.use("/api/v1/mcp", mcpRoutes);
app.use("/api/mcp", mcpRoutes);
app.use("/api/assistant", assistantRoutes);
if (!redirectFastPath) registerRedirectRoute(app);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
