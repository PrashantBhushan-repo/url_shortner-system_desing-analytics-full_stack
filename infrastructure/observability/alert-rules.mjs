import fs from 'node:fs';

export function alertThresholds(overrides = '') {
  const defaults = JSON.parse(fs.readFileSync(new URL('./alert-thresholds.json', import.meta.url)));
  const supplied = overrides ? JSON.parse(overrides) : {};
  if (!supplied || Array.isArray(supplied) || typeof supplied !== 'object') throw new Error('Alert thresholds must be a JSON object');
  for (const key of Object.keys(supplied)) if (!(key in defaults)) throw new Error(`Unknown alert threshold: ${key}`);
  const values = { ...defaults, ...supplied };
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`Invalid positive alert threshold: ${key}`);
    if (['windowMinutes', 'httpMinRequests', 'httpMinErrors', 'redirectMinRequests', 'clickQueueWaitingJobs', 'failedJobs', 'assistantMinRequests', 'assistantUnknownUsageCalls', 'assistantCostMicrosPerHour', 'assistantMinFeedback', 'stalledJobs'].includes(key) && !Number.isInteger(value)) throw new Error(`Alert threshold must be an integer: ${key}`);
  }
  if (values.windowMinutes < 5 || values.windowMinutes > 60) throw new Error('Alert windowMinutes must be between 5 and 60');
  if (values.redisMemoryRatio >= 1 || values.pgConnectionRatio >= 1) throw new Error('Memory and connection ratios must be below 1');
  if (values.assistantErrorRatio >= 1 || values.assistantNegativeFeedbackRatio >= 1) throw new Error('Assistant ratios must be below 1');
  if (values.httpErrorRatio >= 1 || values.httpMinErrors > values.httpMinRequests) throw new Error('Invalid HTTP error ratio or sample minimum');
  return values;
}

export function alertChecks(environment, t = alertThresholds()) {
  if (!['development', 'production', 'test'].includes(environment)) throw new Error('Invalid alert environment');
  const env = `environment="${environment}"`;
  const window = `${t.windowMinutes}m`;
  const requests = `sum(increase(pburls_http_requests_total{${env}}[${window}]))`;
  const errors = `(sum(increase(pburls_http_requests_total{${env},status_code=~"5.."}[${window}])) or vector(0))`;
  const redirect = `${env},route="/r/:shortCode"`;
  const queue = `${env},service="pburls-worker"`;
  const healthy = `max by(queue) (pburls_queue_poll_success{${queue}}) == 1`;
  const age = `max by(queue) (pburls_queue_oldest_waiting_created_timestamp_seconds{${queue},queue="click-queue"})`;
  const description = 'Inspect PBUrls dashboards and correlated traces. Thresholds are initial budgets, not a measured SLO.';
  // Assistant: stage "total" outcome is ok | rejected (4xx, auth, budget limit) | error (failure).
  const total = `${env},stage="total"`;
  const assistantRequests = `sum(increase(pburls_assistant_stage_duration_seconds_count{${total}}[${window}]))`;
  const assistantErrors = `(sum(increase(pburls_assistant_stage_duration_seconds_count{${total},outcome="error"}[${window}])) or vector(0))`;
  const votes = `sum(increase(pburls_assistant_feedback_total{${env}}[6h]))`;
  const downVotes = `(sum(increase(pburls_assistant_feedback_total{${env},rating="down"}[6h])) or vector(0))`;
  const costNote = 'Cost is an estimate from configured token rates, not a provider invoice.';
  return [
    ['app-down', 'Application scrape down', `min(up{${env},job="app"})`, '$A < 1', '2m', description],
    ['telemetry-missing', 'Application telemetry missing', `absent_over_time(up{${env},job="app"}[5m])`, '$A > 0', '1m', description],
    ['server-errors', 'Sustained HTTP server errors', `((${errors} / clamp_min(${requests}, 1)) and (${requests} >= ${t.httpMinRequests}) and (${errors} >= ${t.httpMinErrors})) or vector(0)`, `$A > ${t.httpErrorRatio}`, '5m', `Over ${t.httpErrorRatio * 100}% HTTP 5xx with at least ${t.httpMinRequests} requests and ${t.httpMinErrors} server errors in ${window}, sustained 5m. Low traffic alone does not trigger this ratio alert. Check HTTPS and availability alerts too.`],
    ['redirect-slow', 'Sustained slow redirect p95', `(histogram_quantile(0.95,sum by(le)(rate(pburls_http_request_duration_seconds_bucket{${redirect}}[${window}]))) and (sum(increase(pburls_http_request_duration_seconds_count{${redirect}}[${window}])) >= ${t.redirectMinRequests})) or vector(0)`, `$A > ${t.redirectP95Seconds}`, '5m', `Redirect p95 exceeds ${t.redirectP95Seconds}s with at least ${t.redirectMinRequests} observations in ${window}, sustained 5m. Histogram percentiles are estimates; compare controlled baselines before changing the budget.`],
    ['queue-backlog', 'Click queue backlog or excessive wait', `((max by(queue) (pburls_queue_jobs{${queue},queue="click-queue",state="waiting"}) > ${t.clickQueueWaitingJobs}) or ((time() - ${age} > ${t.clickQueueWaitSeconds}) and (${age} > 0))) and on(queue) (${healthy})`, '$A > 0', '2m', `More than ${t.clickQueueWaitingJobs} waiting click jobs OR the head waiting click was created over ${t.clickQueueWaitSeconds}s ago, sustained 2m. Age includes previous retries and is not a scan of all job timestamps. Check worker and Redis health; collection failures are not valid zero backlogs.`],
    ['queue-errors', 'Worker jobs remain in failed state', `max by(queue) (pburls_queue_jobs{${queue},state="failed"}) and on(queue) (${healthy})`, `$A >= ${t.failedJobs}`, '5m', `At least ${t.failedJobs} job(s) remain in BullMQ failed state for 5m. Retrying jobs in delayed/waiting/active states do not count. Failed jobs retained from earlier releases still need investigation; fix and deliberately retry/remove them. Attempt counters/logs remain available for debugging recovered retries.`],
    ['postgres-down', 'PostgreSQL exporter cannot connect', `pg_up{${env}}`, '$A < 1', '2m', description],
    ['redis-down', 'Redis exporter cannot connect', `redis_up{${env}}`, '$A < 1', '2m', description],
    ['disk-low', 'Persistent data disk below 15 percent free', `node_filesystem_avail_bytes{${env},mountpoint="/srv/pburls-data"} / node_filesystem_size_bytes{${env},mountpoint="/srv/pburls-data"}`, '$A < 0.15', '5m', description],
    ['https-down', 'Public HTTPS probe failing', `probe_success{${env}}`, '$A < 1', '2m', description],
    ['tls-expiry', 'TLS certificate expires within 14 days', `probe_ssl_earliest_cert_expiry{${env}} - time()`, '$A < 1209600', '10m', description],
    ['assistant-errors', 'Assistant request failures', `((${assistantErrors} / clamp_min(${assistantRequests}, 1)) and (${assistantRequests} >= ${t.assistantMinRequests})) or vector(0)`, `$A > ${t.assistantErrorRatio}`, '5m', `Over ${t.assistantErrorRatio * 100}% of assistant requests ended in outcome=error (not 4xx/budget rejections) with at least ${t.assistantMinRequests} requests in ${window}, sustained 5m. Check the Assistant dashboard stage panels and the circuit breaker / provider status. Initial budget, not a measured SLO.`],
    ['assistant-slow', 'Assistant p95 latency high', `(histogram_quantile(0.95, sum by(le)(rate(pburls_assistant_stage_duration_seconds_bucket{${total}}[${window}]))) and (${assistantRequests} >= ${t.assistantMinRequests})) or vector(0)`, `$A > ${t.assistantP95Seconds}`, '5m', `Assistant end-to-end p95 exceeds ${t.assistantP95Seconds}s with at least ${t.assistantMinRequests} requests in ${window}, sustained 5m. Find the slow stage in the Assistant dashboard (llm.*, embed, search, tools). Initial budget, not a measured SLO.`],
    ['assistant-unknown', 'Assistant provider usage unknown', `sum(increase(pburls_assistant_provider_calls_total{${env},status="unknown"}[${window}])) or vector(0)`, `$A >= ${t.assistantUnknownUsageCalls}`, '5m', `At least ${t.assistantUnknownUsageCalls} provider calls in ${window} could not be settled from usageMetadata. Their reservation stays charged, but real spend may differ. Inspect AssistantUsageCall rows with status UNKNOWN.`],
    ['assistant-spend', 'Assistant estimated spend high', `sum(increase(pburls_assistant_estimated_cost_micros_total{${env}}[1h])) or vector(0)`, `$A > ${t.assistantCostMicrosPerHour}`, '5m', `Estimated assistant spend over the last hour exceeds ${t.assistantCostMicrosPerHour} micro-units. ${costNote} The daily global/actor budgets still cap spend; this alerts earlier on unusual bursts.`],
    // Bottleneck rules: each names the saturated resource, not just a symptom.
    ['db-pool-wait', 'Database pool queueing', `(sum by(client)(rate(pburls_prisma_pool_wait_seconds_sum{${env}}[${window}])) / clamp_min(sum by(client)(rate(pburls_prisma_pool_wait_seconds_count{${env}}[${window}])), 0.001)) and on(client) (max by(client)(pburls_prisma_pool_connections{${env},state="busy"}) >= max by(client)(pburls_prisma_pool_connections{${env},state="open"}) * 0.9)`, `$A > ${t.dbPoolMeanWaitSeconds}`, '5m', 'Queries wait for a free Prisma connection while the pool is nearly all busy. Raise connection_limit, shorten transactions or find the slow query; check pg connections against max_connections first.'],
    ['loop-lag', 'Node event loop lagging', `max by(service)(pburls_nodejs_eventloop_lag_p99_seconds{${env}})`, `$A > ${t.eventLoopLagSeconds}`, '5m', 'The process is CPU-bound or blocked synchronously, so every request in it slows down. Compare CPU, GC time and the slow-request logs.'],
    ['redis-memory', 'Redis memory near its limit', `redis_memory_used_bytes{${env}} / (redis_memory_max_bytes{${env}} > 0)`, `$A > ${t.redisMemoryRatio}`, '5m', 'Redis runs with noeviction: at the limit, writes (including queue jobs and rate limits) fail instead of evicting keys.'],
    ['pg-connections', 'PostgreSQL connections near max_connections', `sum(pburls_pg_connections_count{${env}}) / max(pburls_pg_limits_max_connections{${env}})`, `$A > ${t.pgConnectionRatio}`, '5m', 'Summed pools (API, analytics, worker, assistant) approach max_connections; new connections will be refused.'],
    ['queue-stalled', 'Worker jobs stalling', `sum by(queue)(increase(pburls_queue_stalled_total{${env}}[${window}]))`, `$A >= ${t.stalledJobs}`, '5m', 'A worker stopped renewing a job lock: blocked event loop, crash mid-job or overloaded worker.'],
    ['assistant-feedback', 'Assistant negative feedback high', `((${downVotes} / clamp_min(${votes}, 1)) and (${votes} >= ${t.assistantMinFeedback})) or vector(0)`, `$A > ${t.assistantNegativeFeedbackRatio}`, '30m', `Over ${t.assistantNegativeFeedbackRatio * 100}% of at least ${t.assistantMinFeedback} votes in 6h are thumbs-down. A signal to review, not proof answers are wrong.`],
  ];
}
