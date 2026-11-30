// Builds bench/obs/dashboards/pburls-bench.json: the "PBUrls · Bench run" dashboard used for the report's screenshots.
// Run: node bench/obs/make-dashboard.mjs   (then bench\sync-src.ps1 copies it to D:\bench\obs; Grafana reloads it within 30 s)
import { writeFileSync } from 'node:fs';

const ds = { type: 'prometheus', uid: 'prometheus' };
const R = '[$__rate_interval]';
const K = 'testid=~"$testid"';
let id = 0;
const panels = [];
let y = 0;
const TALL = 13; // panels with one line per container: tall enough that the legend shows every container

function row(title) {
  panels.push({ id: ++id, type: 'row', title, collapsed: false, gridPos: { h: 1, w: 24, x: 0, y }, panels: [] });
  y += 1;
}
// cells: [title, unit, [[expr, legend]], description?, extra fieldConfig]
function line(cells, h = 8) {
  const w = 24 / cells.length;
  cells.forEach(([title, unit, targets, description = '', defaults = {}], i) => {
    panels.push({
      id: ++id, type: 'timeseries', title, description, datasource: ds,
      gridPos: { h, w, x: i * w, y },
      fieldConfig: { defaults: { unit, min: 0, custom: { lineWidth: 2, fillOpacity: 8, showPoints: 'never' }, ...defaults }, overrides: [] },
      options: { legend: { displayMode: 'table', placement: 'bottom', calcs: ['mean', 'max', 'lastNotNull'] }, tooltip: { mode: 'multi', sort: 'desc' } },
      targets: targets.map(([expr, legendFormat], j) => ({ refId: String.fromCharCode(65 + j), datasource: ds, expr, legendFormat })),
    });
  });
  y += h;
}

row('1. Load test (k6, the client side): what a user would see');
line([
  ['Requests / second by flow', 'reqps', [[`sum by(flow)(rate(k6_http_reqs_total{${K}}${R}))`, '{{flow}}'], [`sum(rate(k6_http_reqs_total{${K}}${R}))`, 'total']]],
  ['Virtual users', 'none', [[`sum(k6_vus{${K}})`, 'VUs']]],
  ['Failed requests (fraction)', 'percentunit', [[`sum(rate(k6_http_req_failed_total{${K},condition="nonzero"}${R})) / clamp_min(sum(rate(k6_http_reqs_total{${K}}${R})), 1e-9)`, 'failed']], 'From k6: non-2xx/3xx responses and timeouts.', { max: 1 }],
]);
line([
  ['Latency p95 by flow', 'ms', [[`histogram_quantile(0.95, sum by(le, flow)(rate(k6_http_req_duration_milliseconds_bucket{${K}}${R})))`, '{{flow}}']], 'Estimated from k6 histogram buckets (0, 5, 10, 25, 50, 75, 100, 250 ms ...). The exact figures in the report come from k6\'s summary.json.'],
  ['Latency p99 by flow', 'ms', [[`histogram_quantile(0.99, sum by(le, flow)(rate(k6_http_req_duration_milliseconds_bucket{${K}}${R})))`, '{{flow}}']], 'Estimated from k6 histogram buckets; exact figures come from summary.json.'],
  ['Mean latency by flow', 'ms', [[`sum by(flow)(rate(k6_http_req_duration_milliseconds_sum{${K}}${R})) / clamp_min(sum by(flow)(rate(k6_http_req_duration_milliseconds_count{${K}}${R})), 1e-9)`, '{{flow}}']]],
]);

row('2. Containers: CPU and memory against each container\'s limit');
line([
  ['CPU cores used by container', 'none', [[`sum by(container)(rate(container_cpu_usage_seconds_total{container!=""}${R}))`, '{{container}}']], '1 = one full CPU core.'],
  ['CPU used as a fraction of the container\'s limit', 'percentunit', [[`sum by(container)(rate(container_cpu_usage_seconds_total{container!=""}${R})) / on(container) (max by(container)(container_spec_cpu_quota{container!=""}) / max by(container)(container_spec_cpu_period{container!=""}))`, '{{container}}']], '1 (100%) = the container is using all the CPU Docker allows it: it is CPU-bound.'],
], TALL);
line([
  ['Memory used by container (working set)', 'bytes', [[`max by(container)(container_memory_working_set_bytes{container!=""})`, '{{container}}']]],
  ['Memory used as a fraction of the container\'s limit', 'percentunit', [[`max by(container)(container_memory_working_set_bytes{container!=""}) / on(container) max by(container)(container_spec_memory_limit_bytes{container!=""} > 0)`, '{{container}}']], 'Near 1 (100%) = close to being killed for running out of memory.'],
], TALL);
line([
  ['Disk read / write by container', 'Bps', [[`sum by(container)(rate(container_fs_reads_bytes_total{container!=""}${R}))`, '{{container}} read'], [`sum by(container)(rate(container_fs_writes_bytes_total{container!=""}${R}))`, '{{container}} write']]],
  ['Network received / sent by container', 'Bps', [[`sum by(container)(rate(container_network_receive_bytes_total{container!=""}${R}))`, '{{container}} in'], [`sum by(container)(rate(container_network_transmit_bytes_total{container!=""}${R}))`, '{{container}} out']]],
], TALL);

row('3. Backend and worker (server side)');
line([
  ['Backend requests / second by route', 'reqps', [[`sum by(route)(rate(pburls_http_requests_total{service="pburls-backend"}${R}))`, '{{route}}']]],
  ['Backend latency p95 by route (server side)', 's', [[`histogram_quantile(0.95, sum by(le, route)(rate(pburls_http_request_duration_seconds_bucket{service="pburls-backend"}${R})))`, '{{route}}']], 'Time inside Node.js. The gap to k6\'s latency is Nginx + network + queueing.'],
  ['Event loop lag p99', 's', [[`max by(service)(pburls_nodejs_eventloop_lag_p99_seconds)`, '{{service}}']], 'High lag = the Node.js process is CPU-bound or blocked.'],
], 11);
line([
  ['Click queue: waiting / active / delayed jobs', 'none', [[`sum by(state)(pburls_queue_jobs{queue="click-queue",state=~"waiting|active|delayed"})`, '{{state}}']], 'Waiting rising steadily = the worker cannot keep up.'],
  ['Worker: jobs / second by outcome', 'ops', [[`sum by(queue, outcome)(rate(pburls_queue_jobs_total${R}))`, '{{queue}} {{outcome}}']]],
  ['Click: queued to saved, p95', 's', [[`histogram_quantile(0.95, sum by(le)(rate(pburls_queue_end_to_end_seconds_bucket{queue="click-queue"}${R})))`, 'p95']]],
], 11);
line([
  ['Prisma pool: busy vs open connections', 'none', [[`sum by(service, client, state)(pburls_prisma_pool_connections{state=~"busy|open"})`, '{{service}} {{client}} {{state}}']]],
  ['Prisma pool: mean wait for a connection', 's', [[`sum by(service, client)(rate(pburls_prisma_pool_wait_seconds_sum${R})) / clamp_min(sum by(service, client)(rate(pburls_prisma_pool_wait_seconds_count${R})), 1e-9)`, '{{service}} {{client}}']], 'Above zero = requests are queuing for a database connection.'],
  ['Database query p95 by client and operation', 's', [[`histogram_quantile(0.95, sum by(le, client, operation)(rate(pburls_database_query_duration_seconds_bucket${R})))`, '{{client}} {{operation}}']]],
], 11);

row('4. PostgreSQL and Redis');
line([
  ['PostgreSQL connections by state', 'none', [[`sum by(state)(pburls_pg_connections_count)`, '{{state}}'], [`max(pburls_pg_limits_max_connections)`, 'max_connections']]],
  ['PostgreSQL transactions / second', 'ops', [[`sum(rate(pg_stat_database_xact_commit{datname="pburls_bench"}${R}))`, 'commits'], [`sum(rate(pg_stat_database_xact_rollback{datname="pburls_bench"}${R}))`, 'rollbacks']]],
  ['PostgreSQL cache hit fraction', 'percentunit', [[`sum(rate(pg_stat_database_blks_hit{datname="pburls_bench"}${R})) / clamp_min(sum(rate(pg_stat_database_blks_hit{datname="pburls_bench"}${R})) + sum(rate(pg_stat_database_blks_read{datname="pburls_bench"}${R})), 1e-9)`, 'hit']], 'Below ~0.99 = Postgres is reading from disk because the data does not fit in memory.', { max: 1 }],
]);
line([
  ['PostgreSQL blocks read from disk / second', 'none', [[`sum(rate(pg_stat_database_blks_read{datname="pburls_bench"}${R}))`, 'blocks (8 KB)']]],
  ['PostgreSQL sessions waiting on a lock; longest query (s)', 'none', [[`max(pburls_pg_activity_lock_waiters)`, 'lock waiters'], [`max(pburls_pg_activity_longest_running_query_seconds)`, 'longest query (s)']]],
  ['Redis commands / second; memory', 'none', [[`sum(rate(redis_commands_processed_total${R}))`, 'commands/s'], [`max(redis_memory_used_bytes) / 1048576`, 'memory (MB)']]],
]);

const dashboard = {
  uid: 'pburls-bench', title: 'PBUrls · Bench run', tags: ['pburls', 'bench'], editable: true, schemaVersion: 39,
  description: 'One screen per load-test run: k6 results, per-container CPU/memory against limits, app, worker, PostgreSQL and Redis. Pick the run in "Test run"; set the time range to the run.',
  time: { from: 'now-15m', to: 'now' }, refresh: '5s', graphTooltip: 1,
  templating: { list: [{
    name: 'testid', label: 'Test run', type: 'query', datasource: ds,
    query: { query: 'label_values(k6_vus, testid)', refId: 'q' }, definition: 'label_values(k6_vus, testid)',
    refresh: 2, sort: 2, includeAll: false, multi: false,
  }] },
  // Marks added by bench/mark.ps1 (and run-k6.ps1) for the selected run, shown on every graph.
  annotations: { list: [
    ['Run start / end', 'bench-run', 'blue'],
    ['Load steps', 'bench-step', 'rgba(120, 120, 120, 0.6)'],
    ['Key points', 'bench-key', 'red'],
  ].map(([name, tag, iconColor]) => ({
    name, enable: true, hide: false, iconColor,
    datasource: { type: 'grafana', uid: '-- Grafana --' },
    target: { type: 'tags', tags: ['$testid', tag], matchAny: false, limit: 200 },
  })) },
  panels,
};
writeFileSync(new URL('./dashboards/pburls-bench.json', import.meta.url), JSON.stringify(dashboard, null, 2) + '\n');
console.log(`pburls-bench.json: ${panels.length} panels`);
