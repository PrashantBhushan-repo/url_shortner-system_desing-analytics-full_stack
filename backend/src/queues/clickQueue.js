import { Queue } from "bullmq";
import { config } from "../config/config.js";
import "../telemetry/redis.js";
import { injectTraceContext } from "../telemetry/bullmqTelemetry.js";
import { traceAnalytics } from "../telemetry/businessSpans.js";
import client from "prom-client";
import { metricsRegistry } from "../telemetry/metrics.js";

let redisHost = "127.0.0.1";
let redisPort = 6379;

try {
  const parsed = new URL(config.redisUrl);
  redisHost = parsed.hostname;
  redisPort = parseInt(parsed.port, 10) || 6379;
} catch (e) {
  console.error("Failed to parse REDIS_URL, using localhost:6379 fallback:", e.message);
}

export const queueConnectionOptions = {
  host: redisHost,
  port: redisPort,
  maxRetriesPerRequest: null,
  connectionName: "pburls-bullmq",
};

export const clickQueue = new Queue("click-queue", {
  connection: queueConnectionOptions,
});

clickQueue.on("error", (err) => {
  // Gracefully handle offline redis queue error
});

// ---- Grouping clicks into one queue job (performance report: Stage 4, C10, finding F26) ----
// One BullMQ job per click cost Redis several Lua scripts per click (~70% of its CPU at 800 clicks/s). Clicks are
// now collected for up to CLICK_ENQUEUE_BATCH_MS (default 50 ms) or CLICK_ENQUEUE_BATCH_MAX clicks (default 200),
// whichever comes first, and queued as ONE "click-batch" job. The redirect never waits for this.
// Trade-off (accepted by the owner, 2026-11-28): if this process crashes, the clicks collected in the last
// <= 50 ms are lost (only counts; redirects are unaffected). On a normal shutdown flushClickBuffer() sends them first.
// CLICK_ENQUEUE_BATCH_MS=0 restores one job per click exactly as before.
const BATCH_MS = Number(process.env.CLICK_ENQUEUE_BATCH_MS ?? 50);
const BATCH_MAX = Number(process.env.CLICK_ENQUEUE_BATCH_MAX || 200);
const enqueueClicks = new client.Counter({
  name: 'pburls_click_enqueue_total',
  help: 'Clicks handed to the click queue, by outcome: buffered, sent (in a queue job) or lost (queueing failed twice)',
  labelNames: ['outcome'], registers: [metricsRegistry],
});
const enqueueBatchSize = new client.Histogram({
  name: 'pburls_click_enqueue_batch_size', help: 'Clicks per click-batch queue job',
  buckets: [1, 2, 5, 10, 20, 50, 100, 200], registers: [metricsRegistry],
});
let buffer = [];
let timer = null;

const sendBatch = async (clicks) => {
  const job = injectTraceContext("click-queue", "click-batch", { clicks });
  const options = { removeOnComplete: { count: 1000 }, removeOnFail: { count: 1000 } };
  try {
    await clickQueue.add("click-batch", job, options);
  } catch (first) {
    try {
      await clickQueue.add("click-batch", job, options); // one retry (e.g. a Redis reconnect)
    } catch (err) {
      enqueueClicks.inc({ outcome: 'lost' }, clicks.length);
      console.error(`Failed to queue ${clicks.length} clicks (lost): ${err.message}`);
      return;
    }
  }
  enqueueClicks.inc({ outcome: 'sent' }, clicks.length);
  enqueueBatchSize.observe(clicks.length);
};

export const flushClickBuffer = async () => {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!buffer.length) return;
  const clicks = buffer;
  buffer = [];
  await sendBatch(clicks);
};

export const addClickJob = async (data) => {
  if (BATCH_MS > 0) {
    buffer.push(data);
    enqueueClicks.inc({ outcome: 'buffered' });
    if (buffer.length >= BATCH_MAX) return flushClickBuffer();
    if (!timer) timer = setTimeout(() => { flushClickBuffer().catch(() => {}); }, BATCH_MS);
    return;
  }
  return traceAnalytics(
    { operation: "enqueue_click", eventType: "click", urlId: data?.urlId },
    async () => {
      const tracedData = injectTraceContext("click-queue", "click-event", data);
      await clickQueue.add("click-event", tracedData, {
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 1000 },
      });
    }
  );
};

