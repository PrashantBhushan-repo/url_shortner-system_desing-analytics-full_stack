import { shutdownTelemetry } from "../otel.js";
import { observePrismaQuery, registerPrismaMetrics, withSlowQueryContext } from '../src/telemetry/database.js';
import { Worker, Queue } from "bullmq";
import { resolveGeoLocation } from "../src/utils/location.js";
import { UAParser } from "ua-parser-js";
import { resolveBrowserIdentity } from '../src/utils/browserIdentity.js';
import crypto from "crypto";
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from "../src/generated/prisma/index.js";
import { initRedis, getRedisClient, closeRedisConnection } from "../src/config/redisClient.js";
import { queueConnectionOptions, clickQueue } from "../src/queues/clickQueue.js";
import { sendEmail } from "../src/utils/mailer.js";
import { invalidateSubscriptionCache } from "../src/services/planLimitService.js";
import { wrapWorkerJob } from "../src/telemetry/bullmqTelemetry.js";
import { startMetricsServer, monitorQueues, queueStalledTotal, metricsRegistry } from "../src/telemetry/metrics.js";
import promClient from "prom-client";
import { startAssistantEvaluation } from "../src/assistant/evaluation/queue.js";
import { createClickBatcher, writeClickBatch } from "./clickBatcher.js";

const basePrisma = new PrismaClient({ log: [{ level: 'query', emit: 'event' }] });
basePrisma.$on?.('query', observePrismaQuery);
registerPrismaMetrics(basePrisma, 'worker');
const prisma = withSlowQueryContext(basePrisma);
// Click writes are batched (worker/clickBatcher.js). Many click jobs must be in flight at once for batches to form,
// so click-queue concurrency is higher than before (was 5). Both are settings; defaults measured in the report (Stage 4).
// Clicks written to the database (a queue job can hold many clicks since C10, so job counts are not click counts).
const clicksWritten = new promClient.Counter({ name: "pburls_clicks_written_total", help: "Clicks written to the database by the worker, by outcome", labelNames: ["outcome"], registers: [metricsRegistry] });
const CLICK_CONCURRENCY = Number(process.env.CLICK_WORKER_CONCURRENCY || 100);
const clickBatcher = createClickBatcher({
  write: (items) => writeClickBatch(prisma, items),
  maxBatch: Number(process.env.CLICK_BATCH_MAX || 200),
  maxWaitMs: Number(process.env.CLICK_BATCH_WAIT_MS || 20),
  onBatch: ({ ok, size, err }) => {
    clicksWritten.inc({ outcome: ok ? "saved" : "failed" }, size);
    if (!ok) console.error(`Click batch of ${size} failed: ${err?.message}`);
  },
});
const metricsServer = startMetricsServer(Number(process.env.METRICS_PORT || 9465));
const FAILED_JOB_RETENTION_SECONDS = 24 * 60 * 60;
const FAILED_JOB_RETENTION_COUNT = 50;
const resources = [];
let stopRecovery, stopQueueMetrics, heartbeat, shuttingDown = false;
const heartbeatPath = path.join(os.tmpdir(), 'pburls-worker-ready');

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(heartbeat);
  stopRecovery?.();
  stopQueueMetrics?.();
  fs.rmSync(heartbeatPath, { force: true });
  // Allow in-flight jobs to finish before Docker's stop_grace_period expires.
  setTimeout(() => process.exit(1), 110000).unref();
  await Promise.allSettled(resources.map(resource => resource.close()));
  await Promise.allSettled([clickQueue.close(), closeRedisConnection(), prisma.$disconnect()]);
  metricsServer.close();
  await shutdownTelemetry();
  process.exit(0);
});

// Helper to build a stable visitor fingerprint based on session, IP, and User Agent
const getVisitorKey = (visitorId, sessionId, ip, ua) => {
  if (visitorId) {
    return `cookie:${visitorId}`;
  }
  if (sessionId) {
    return `session:${sessionId}`;
  }
  return `ipua:${ip || "unknown"}:${ua || "unknown"}`;
};

const getVisitorId = (visitorKey) => {
  return crypto.createHash("sha256").update(visitorKey).digest("hex");
};

// Heuristic to check if a user-agent represents a search bot or crawler
const isUserAgentBot = (ua, parserResult) => {
  if (parserResult.device?.type === "bot") return true;
  const botRegex = /bot|crawl|spider|slurp|tracker|googlebot|bingbot|yandex|baidu|duckduckbot/i;
  return botRegex.test(ua);
};

// Rate-limiting check to spot spam bots (sliding window in Redis)
const checkRateLimitBot = async (redis, ip, urlId) => {
  const rateKey = `rate:${ip}:${urlId}`;
  try {
    const currentRate = await redis.incr(rateKey);
    if (currentRate === 1) {
      await redis.expire(rateKey, 10); // 10 second window
    }
    return currentRate > 10; // Flag as bot if more than 10 clicks in 10 seconds
  } catch (err) {
    console.error("Redis rate limit check error:", err.message);
    return false;
  }
};

// Worker job processor for Click Events
// One click: parse, enrich, Redis counters, then its rows go to the click batcher (waits until committed).
const processOneClick = async (data) => {
  const { urlId, ip, userAgent, referrer, sessionId, isQrScan, timestamp } = data;
  
  const redis = getRedisClient();
  const clickTime = new Date(timestamp);
  
  // 1. Parse User Agent & Device Type
  const uaParser = new UAParser(userAgent);
  const parsedUa = uaParser.getResult();
  const device = parsedUa.device || {};
  const browser = resolveBrowserIdentity(parsedUa.browser, data.browserBrands);
  const os = parsedUa.os || {};

  let deviceType = device.type || "desktop";
  let browserName = browser.name || "Unknown";
  let osName = os.name || "Unknown";

  if (userAgent) {
    const uaLower = userAgent.toLowerCase();
    
    // Check for API clients / CLIs / Dev tools
    if (uaLower.includes("postman") || uaLower.includes("postmanruntime")) {
      deviceType = "Postman";
      browserName = "Postman Client";
      osName = osName !== "Unknown" ? osName : "API Environment";
    } else if (uaLower.includes("curl")) {
      deviceType = "CLI Client";
      browserName = "curl";
    } else if (uaLower.includes("wget")) {
      deviceType = "CLI Client";
      browserName = "wget";
    } else if (uaLower.includes("http")) {
      if (uaLower.includes("python-requests")) {
        deviceType = "CLI Client";
        browserName = "Python Requests";
      } else if (uaLower.includes("axios") || uaLower.includes("node-fetch")) {
        deviceType = "API Client";
        browserName = "Node.js App";
      }
    }
    
    // Map standard mobile/tablet devices
    if (deviceType === "mobile") {
      deviceType = "smartphone";
    } else if (deviceType === "tablet") {
      deviceType = "tablet";
    } else if (deviceType === "desktop") {
      if (uaLower.includes("ipad")) {
        deviceType = "tablet";
      } else if (uaLower.includes("iphone") || (uaLower.includes("android") && !uaLower.includes("tablet"))) {
        deviceType = "smartphone";
      }
    }
  }

  // 2. Parse GeoIP Location
  const geo = await resolveGeoLocation(ip) || {};

  // 3. Bot Detection Heuristics (Exclude API clients if intended for dev testing, but count rate limit if needed)
  const isUaBot = isUserAgentBot(userAgent, parsedUa);
  const isRateBot = await checkRateLimitBot(redis, ip, urlId);
  const isBot = isUaBot || isRateBot;

  // 4. Calculate Unique Visitor status (Daily HyperLogLog in Redis)
  const visitorKey = getVisitorKey(data.visitorId, sessionId, ip, userAgent);
  const visitorId = getVisitorId(visitorKey);
  const dateBucketStr = clickTime.toISOString().split("T")[0]; // YYYY-MM-DD
  const hllKey = `hll:${urlId}:${dateBucketStr}`;
  
  let isUnique = false;
  try {
    const added = await redis.pfadd(hllKey, visitorId);
    if (added === 1) {
      isUnique = true;
      await redis.expire(hllKey, 86400 * 2); // 2 days TTL
    }
  } catch (err) {
    console.error("Redis HyperLogLog error:", err.message);
  }

  // Parse Referrer Host and Map to friendly names
  let referrerHost = "Direct";
  if (referrer && referrer !== "Direct") {
    try {
      const parsedUrl = new URL(referrer);
      const hostLower = parsedUrl.hostname.toLowerCase();
      if (hostLower.includes("instagram.com")) {
        referrerHost = "Instagram";
      } else if (hostLower.includes("linkedin.com") || hostLower.includes("lnkd.in")) {
        referrerHost = "LinkedIn";
      } else if (hostLower.includes("twitter.com") || hostLower.includes("t.co") || hostLower.includes("x.com")) {
        referrerHost = "Twitter/X";
      } else if (hostLower.includes("facebook.com") || hostLower.includes("fb.com") || hostLower.includes("messenger.com")) {
        referrerHost = "Facebook";
      } else if (hostLower.includes("reddit.com")) {
        referrerHost = "Reddit";
      } else if (hostLower.includes("youtube.com") || hostLower.includes("youtu.be")) {
        referrerHost = "YouTube";
      } else if (hostLower.includes("google.com")) {
        referrerHost = "Google Search";
      } else if (hostLower.includes("naukri.com")) {
        referrerHost = "Naukri";
      } else if (hostLower.includes("yahoo.com")) {
        referrerHost = "Yahoo";
      } else if (hostLower.includes("bing.com")) {
        referrerHost = "Bing";
      } else if (hostLower.includes("github.com")) {
        referrerHost = "GitHub";
      } else if (hostLower.includes("pinterest.com")) {
        referrerHost = "Pinterest";
      } else if (hostLower.includes("quora.com")) {
        referrerHost = "Quora";
      } else if (hostLower.includes("whatsapp.com") || hostLower.includes("wa.me")) {
        referrerHost = "WhatsApp";
      } else if (hostLower.includes("telegram.org") || hostLower.includes("t.me")) {
        referrerHost = "Telegram";
      } else if (hostLower.includes("slack.com")) {
        referrerHost = "Slack";
      } else {
        let hostname = parsedUrl.hostname;
        if (hostname.startsWith("www.")) {
          hostname = hostname.substring(4);
        }
        referrerHost = hostname;
      }
    } catch {
      referrerHost = "Unknown";
    }
  } else {
    // If no referrer, check if it's an API/CLI client UA and classify under that client name
    const uaLower = userAgent ? userAgent.toLowerCase() : "";
    if (uaLower.includes("postman") || uaLower.includes("postmanruntime")) {
      referrerHost = "Postman";
    } else if (uaLower.includes("curl")) {
      referrerHost = "curl";
    } else if (uaLower.includes("wget")) {
      referrerHost = "wget";
    } else if (uaLower.includes("python-requests")) {
      referrerHost = "Python Requests";
    } else if (uaLower.includes("axios") || uaLower.includes("node-fetch")) {
      referrerHost = "Node.js API";
    } else {
      referrerHost = "Direct";
    }
  }

  // 5 + 6. Database writes: the click row and its hourly/daily rollups. They are handed to the click batcher, which
  // writes many clicks in one transaction (worker/clickBatcher.js); this job resolves once its click is committed.
  // (Before: prisma.click.create + two prisma upserts per click; same resulting rows.)
  const urlBigIntId = BigInt(urlId);
  const bucketStart = new Date(clickTime);
  bucketStart.setUTCMinutes(0, 0, 0);
  bucketStart.setUTCMilliseconds(0);
  const bucketDate = new Date(clickTime);
  bucketDate.setUTCHours(0, 0, 0, 0);
  await clickBatcher.add({
    rollup: {
      urlId: urlBigIntId, bucketStart, bucketDate,
      total: isBot ? 0 : 1, unique: (!isBot && isUnique) ? 1 : 0, bot: isBot ? 1 : 0,
      country: geo.country, referrerHost, deviceType,
    },
    click: {
      url_id: urlBigIntId,
      visitor_id: visitorId,
      ip_address: ip,
      clicked_at: clickTime,
      browser: browserName,
      browser_version: browser.version || "Unknown",
      operating_system: osName,
      os_version: os.version || "Unknown",
      device_type: deviceType,
      device_name: device.model || "Unknown",
      platform: osName,
      user_agent: userAgent,
      country: geo.country || "Unknown",
      state: geo.region || "Unknown",
      city: geo.city || "Unknown",
      latitude: geo.ll?.[0] ?? null,
      longitude: geo.ll?.[1] ?? null,
      timezone: geo.timezone || "Unknown",
      referrer: referrer || "Direct",
      referer_host: referrerHost,
      utm_source: data.utm?.utm_source || null,
      utm_medium: data.utm?.utm_medium || null,
      utm_campaign: data.utm?.utm_campaign || null,
      is_qr_scan: isQrScan === true,
      is_unique: isUnique,
      is_bot: isBot,
      session_id: sessionId || null,
    },
  });

  // 7. Increment Real-time Minute Counter (10 min TTL)
  const minuteBucket = Math.floor(Date.now() / 60000);
  const rtKey = `rt_clicks:${urlId}:${minuteBucket}`;
  try {
    const currentRt = await redis.incr(rtKey);
    if (currentRt === 1) {
      await redis.expire(rtKey, 600); // 10 min TTL
    }
  } catch (err) {
    console.error("Redis real-time click count error:", err.message);
  }

  // 8. Publish Live Broadcast message to Redis
  const wsChannel = `ws:url:${urlId}`;
  const tickPayload = {
    urlId: urlId.toString(),
    country: geo.country || "Unknown",
    device: deviceType,
    timestamp: clickTime.toISOString(),
  };
  try {
    await redis.publish(wsChannel, JSON.stringify(tickPayload));
  } catch (err) {
    console.error("Redis publish error:", err.message);
  }
  // (Step 9, deleting "dash_cache:<id>:overview:*" keys with KEYS, was removed: nothing creates those keys any more,
  // and KEYS scanned all of Redis on every click: finding F1, report Stage 2.)
};

// A queue job holds either one click ("click-event", the old format, still accepted) or many clicks
// ("click-batch", grouped by the backend for up to 50 ms: C10). All clicks of a job are processed concurrently and
// join the same write batches; the job completes when every one of its clicks is committed.
const processClickEvent = async (job) => {
  if (job.name === "click-batch" && Array.isArray(job.data?.clicks)) {
    await Promise.all(job.data.clicks.map(processOneClick));
    return;
  }
  await processOneClick(job.data);
};

// URL Destination health check bot
const checkLinkHealth = async (longUrl) => {
  try {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), 5000); // 5s timeout
    const res = await fetch(longUrl, {
      method: "HEAD",
      signal: controller.signal,
      headers: { "User-Agent": "PBUrls-Health-Bot/1.0" },
    });
    clearTimeout(id);
    return res.status >= 200 && res.status < 400;
  } catch {
    try {
      const controller = new AbortController();
      const id = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(longUrl, {
        method: "GET",
        signal: controller.signal,
        headers: { "User-Agent": "PBUrls-Health-Bot/1.0" },
      });
      clearTimeout(id);
      return res.status >= 200 && res.status < 400;
    } catch {
      return false;
    }
  }
};

// Health Check Repeater Task (processes URLs concurrently in chunks of 5 to avoid blocking/stalling)
const processHealthCheck = async () => {
  console.log("Checking URLs health...");
  const urls = await prisma.url.findMany({
    where: { is_active: true },
  });

  const chunkSize = 5;
  for (let i = 0; i < urls.length; i += chunkSize) {
    const chunk = urls.slice(i, i + chunkSize);
    await Promise.all(
      chunk.map(async (url) => {
        try {
          const isAlive = await checkLinkHealth(url.long_url);
          const lastChecked = new Date();
          
          if (isAlive) {
            await prisma.url.update({
              where: { id: url.id },
              data: {
                is_alive: true,
                health_check_failures: 0,
                last_checked_at: lastChecked,
              },
            });
          } else {
            const newFailures = url.health_check_failures + 1;
            await prisma.url.update({
              where: { id: url.id },
              data: {
                health_check_failures: newFailures,
                is_alive: newFailures >= 3 ? false : url.is_alive,
                last_checked_at: lastChecked,
              },
            });
          }
        } catch (err) {
          console.error(`Error checking health for URL ID ${url.id}:`, err.message);
        }
      })
    );
  }
  console.log(`Processed health checks for ${urls.length} URLs.`);
};

// Billing recovery is independent of Redis and the daily reminder queue.
import { startBillingRecovery } from '../src/services/billingRecovery.js';

// Billing & Dunning scan: repeatable daily task
const processBillingAndDunning = async () => {
  console.log("⏳ Processing daily billing and dunning scans...");
  const now = new Date();
  
  // 1. Renewal warning emails (3 days before current_period_end)
  const threeDaysFromNow = new Date();
  threeDaysFromNow.setDate(now.getDate() + 3);
  const twoDaysFromNow = new Date();
  twoDaysFromNow.setDate(now.getDate() + 2);

  const expiringSubs = await prisma.subscription.findMany({
    where: {
      status: "ACTIVE",
      cancel_at_period_end: false,
      current_period_end: {
        gte: twoDaysFromNow,
        lte: threeDaysFromNow,
      },
      user: {
        securityEmailAlerts: true
      }
    },
    include: {
      user: true,
      plan: true,
    },
  });

  for (const sub of expiringSubs) {
    try {
      await sendEmail({
        to: sub.user.email,
        subject: "🔔 Subscription Renewal Reminder",
        html: `
          <div style="font-family: Arial, sans-serif; padding: 24px; color: #0f172a; background-color: #f8fafc; border-radius: 16px; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0;">
            <h2 style="color: #0f172a; margin-top: 12px; font-weight: 800;">Renewal Reminder</h2>
            <p>Hello,</p>
            <p>Your paid subscription ends on <strong>${new Date(sub.current_period_end).toLocaleDateString()}</strong>.</p>
            <p>Renew manually in billing settings to extend access. No automatic payment will be taken.</p>
            <p style="color: #64748b; font-size: 14px; margin-top: 20px;">Review the current price and billing cycle before confirming your purchase.</p>
          </div>
        `,
      });
      console.log(`Sent renewal reminder email to ${sub.user.email}`);
    } catch (err) {
      console.error(`Failed to send renewal reminder email to ${sub.user.email}:`, err.message);
    }
  }

  // 2. Expiration and grace-period dunning checking
  const expiredSubs = await prisma.subscription.findMany({
    where: {
      status: { in: ["ACTIVE", "PAST_DUE"] },
      current_period_end: {
        lt: now,
      },
    },
    include: {
      user: true,
      plan: true,
    },
  });

  const freePlan = await prisma.plan.findUnique({
    where: { key: "free" },
  });

  if (!freePlan) {
    console.error("Free plan not found in database. Expiration downgrades halted.");
    return;
  }

  for (const sub of expiredSubs) {
    const gracePeriodEnd = new Date(sub.current_period_end);
    gracePeriodEnd.setDate(gracePeriodEnd.getDate() + 3); // 3 days grace period default

    if (now < gracePeriodEnd) {
      // Within grace period. Shift to PAST_DUE if not already.
      if (sub.status !== "PAST_DUE") {
        await prisma.subscription.updateMany({
          where: { id: sub.id, status: 'ACTIVE', current_period_end: { lt: now } },
          data: { status: "PAST_DUE" },
        });
        await invalidateSubscriptionCache(sub.user_id);
        console.log(`Subscription ${sub.id} set to PAST_DUE (inside 3-day grace period)`);
      }
    } else {
      // Grace period exceeded! Downgrade to free.
      console.log(`Subscription ${sub.id} grace period exceeded. Downgrading user ${sub.user_id} to Free plan.`);
      
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${sub.user_id}, 0))::text`;
        const fresh = await tx.subscription.findFirst({ where: { id: sub.id, status: { in: ['ACTIVE', 'PAST_DUE'] }, current_period_end: { lt: now } } });
        if (!fresh) return;
        // Cancel old subscription
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            status: "EXPIRED",
            canceled_at: new Date(),
          },
        });

        // A purchase may have completed after this scan took its snapshot.
        const replacement = await tx.subscription.findFirst({ where: { user_id: sub.user_id, status: 'ACTIVE', OR: [{ current_period_end: null }, { current_period_end: { gt: now } }] } });
        if (replacement) return;
        // Create new free subscription
        await tx.subscription.create({
          data: {
            user_id: sub.user_id,
            plan_id: freePlan.id,
            billing_cycle: "MONTHLY",
            status: "ACTIVE",
            started_at: new Date(),
          },
        });
      });

      await invalidateSubscriptionCache(sub.user_id);
    }
  }
};

// Start background worker
const startWorker = async () => {
  console.log("Starting background ingestion worker process...");
  stopRecovery = startBillingRecovery();
  
  const redisConnected = await initRedis();
  if (!redisConnected) {
    console.error("Redis unavailable. Billing recovery remains active; ingestion requires Redis.");
    return;
  }

  // 1. Click Ingestion Worker
  const clickWorker = new Worker("click-queue", wrapWorkerJob("click-queue", processClickEvent), {
    connection: queueConnectionOptions,
    concurrency: CLICK_CONCURRENCY,
  });

  clickWorker.on("completed", (job) => {
    console.log(`✅ Click ingestion job completed: ${job.id}`);
  });

  clickWorker.on("stalled", () => queueStalledTotal.inc({ queue: "click-queue" }));
  clickWorker.on("failed", (job, err) => {
    console.error(`❌ Click ingestion job failed: ${job?.id}. Error: ${err.message}`);
  });

  // 2. Health Check Worker (configured with 2 mins lock duration to prevent stalls)
  const healthWorker = new Worker("health-queue", wrapWorkerJob("health-queue", processHealthCheck), {
    connection: queueConnectionOptions,
    lockDuration: 120000,
  });

  healthWorker.on("stalled", () => queueStalledTotal.inc({ queue: "health-queue" }));
  healthWorker.on("completed", () => {
    console.log("✅ Health check completed successfully");
  });

  healthWorker.on("failed", (job, err) => {
    console.error(`❌ Health check job failed: ${err.message}`);
  });

  // 3. Billing & Dunning Worker
  const billingWorker = new Worker("billing-queue", wrapWorkerJob("billing-queue", processBillingAndDunning), {
    connection: queueConnectionOptions,
  });

  billingWorker.on("stalled", () => queueStalledTotal.inc({ queue: "billing-queue" }));
  billingWorker.on("completed", (job) => {
    console.log(`✅ Billing/Dunning job completed: ${job.id}`);
  });

  billingWorker.on("failed", (job, err) => {
    console.error(`❌ Billing/Dunning job failed: ${job?.id}. Error: ${err.message}`);
  });

  // Schedule repeatable job
  // Failed jobs stay inspectable for a day (at most 50), then BullMQ trims them.
  // Without this the failed set grows forever and the queue-errors alert, which
  // fires while any job is in the failed state, never clears after an old incident.
  // Both jobs run on a schedule, so a persistent fault fails again and re-alerts.
  const defaultJobOptions = { removeOnFail: { age: FAILED_JOB_RETENTION_SECONDS, count: FAILED_JOB_RETENTION_COUNT } };
  const healthQueue = new Queue("health-queue", { connection: queueConnectionOptions, defaultJobOptions });
  const billingQueue = new Queue("billing-queue", { connection: queueConnectionOptions, defaultJobOptions });
  resources.push(clickWorker, healthWorker, billingWorker, healthQueue, billingQueue);
  // Optional (ASSISTANT_EVAL_ENABLED): a failure here must never stop click ingestion or billing.
  const assistantEvaluation = await startAssistantEvaluation({ connection: queueConnectionOptions, db: prisma, wrapWorkerJob })
    .catch((error) => { console.error("Assistant evaluation failed to start:", error.message); return null; });
  if (assistantEvaluation) resources.push(assistantEvaluation.worker, assistantEvaluation.queue);
  stopQueueMetrics = monitorQueues([clickQueue, healthQueue, billingQueue, ...(assistantEvaluation ? [assistantEvaluation.queue] : [])]);
  await Promise.all([clickWorker.waitUntilReady(), healthWorker.waitUntilReady(), billingWorker.waitUntilReady(), prisma.$queryRaw`SELECT 1`]);
  
  // Clean old repeatable triggers and insert freshly
  const repeatableJobs = await healthQueue.getRepeatableJobs();
  for (const job of repeatableJobs) {
    await healthQueue.removeRepeatableByKey(job.key);
  }

  const repeatableBillingJobs = await billingQueue.getRepeatableJobs();
  for (const job of repeatableBillingJobs) {
    await billingQueue.removeRepeatableByKey(job.key);
  }

  // Destination health checks visit every active link's URL. LINK_HEALTH_CHECK_ENABLED=false
  // turns them off (load tests use seeded links whose destinations must not be requested).
  const linkHealthCheckEnabled = process.env.LINK_HEALTH_CHECK_ENABLED !== "false";

  // Run health check every 6 hours
  if (linkHealthCheckEnabled) {
    await healthQueue.add("health-check-job", {}, {
      repeat: {
        pattern: "0 */6 * * *",
      },
    });
  } else {
    console.log("Link health checks disabled (LINK_HEALTH_CHECK_ENABLED=false).");
  }

  // Run billing/dunning daily at midnight
  await billingQueue.add("billing-dunning-job", {}, {
    repeat: {
      pattern: "0 0 * * *",
    },
  });

  // Run once immediately on startup
  if (linkHealthCheckEnabled) await healthQueue.add("health-check-job-startup", {});
  await billingQueue.add("billing-dunning-job-startup", {});

  console.log("Background worker is active and listening for events.");
  const beat = () => fs.writeFileSync(heartbeatPath, String(Date.now()));
  beat();
  heartbeat = setInterval(beat, 10000);
};

startWorker().catch((err) => {
  console.error("Background worker failed to start:", err);
  process.exit(1);
});
