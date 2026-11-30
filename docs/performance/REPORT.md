# PBURLS Performance Report

A running log of every performance test on this project: what was set up, what was changed, how it was tested, and what each change did to the numbers.

**How to read this file**
- Section 1–4 describe the setup once (machine, limits, data, method).
- Section 5 lists every hypothesis before testing, so results can be checked against what was expected.
- Section 6 is the stage log: one block per stage, in order. Each block says what changed, how it was tested, and the measured result.
- Section 7 is the summary table of all measured numbers, used for resume bullets.
- Raw numbers for every run live in [`results.csv`](results.csv). This report only quotes them.

**Rules followed in every stage**
1. Change one thing at a time.
2. Restore the same seeded database and flush Redis before every run.
3. Run each test 3 times and report the median.
4. Record every run in `results.csv`, including failed or bad runs.
5. Only numbers measured here go into Section 7. Estimates are marked as estimates.

---

## 1. Environment

### 1.1 Laptop (measured 2026-11-26)
| Resource | Value |
|---|---|
| CPU | AMD Ryzen 5 5625U, 6 cores / 12 threads |
| RAM | 15.3 GB (512 MB reserved for the integrated GPU) |
| Disk | WD PC SN530 NVMe SSD, 512 GB, split into C: (168 GB) and D: (308 GB) |
| OS | Windows 11 Home 22631, WSL 2.7.1, Docker Desktop |

### 1.2 Docker limits (`C:\Users\prash\.wslconfig`)
| Setting | Value |
|---|---|
| CPU | 8 threads |
| Memory | 6 GB (+2 GB swap); may be raised to 8 GB temporarily for replica stages |
| Memory reclaim | `autoMemoryReclaim=gradual` |
| Data disk | `D:\DockerDesktop\wsl\disk\docker_data.vhdx` (all images, containers, volumes) |

### 1.3 Production target this setup imitates
| Item | Value |
|---|---|
| Instance | AWS EC2 t3.small (2 vCPU = 1 physical core, 2 GB RAM, burstable, 20% baseline) |
| Disk | gp3, 3,000 IOPS / 125 MB/s baseline |
| Source | `infrastructure/aws/stack.yml` |

### 1.4 Code under test
| Item | Value |
|---|---|
| Branch | `codex/validate-ec2-deployment-settings` |
| Starting commit | `0e8e585` |
| Each stage records its own commit hash in Section 6. |

---

## 2. Benchmark setup

### 2.1 Where things run
| Activity | Where backend + worker run |
|---|---|
| Everyday coding | Windows (`npm run dev`), not measured |
| Every measured test | Docker, production mode (`NODE_ENV=production`, plain `node`), with resource limits |

### 2.2 Resource profiles
| Container | Profile S (t3.small-like) CPU | RAM | Notes |
|---|---|---|---|
| backend | 0.8 | 512 MB | |
| worker | 0.4 | 384 MB | `concurrency: 5` |
| postgres + pgvector | 0.5 | 768 MB | tuned settings recorded per stage |
| redis | 0.2 | 256 MB | `maxmemory 192mb`, `allkeys-lru` |
| nginx + built frontend | 0.1 | 64 MB | |
| **Total** | **2.0** | **~2 GB** | |
| k6 | outside limits | | runs on Windows |
| lgtm / alloy | stopped during runs unless noted | | |

Profile M (same CPU, 4–8 GB RAM) is used to tell CPU-bound from RAM-bound results.

### 2.3 Database connection budget (Postgres `max_connections` = 100)
| Process | `connection_limit` |
|---|---|
| redirect copies | 5 each |
| api | 15 |
| worker | 10 |
| spare (admin, migrations) | ~10 |

---

## 3. Test data (seeding)

### 3.1 Benchmark database
- Separate database `pburls_bench` in the `pburls_db` container, so development data is untouched.
- Seeded with SQL `generate_series`, not row-by-row Prisma inserts.
- Hourly and daily totals are computed from the seeded clicks with `INSERT … SELECT … GROUP BY`, so they always match.
- `ANALYZE` runs after seeding.

### 3.2 Sizes
| Stage | Users | Links | Clicks | Purpose |
|---|---|---|---|---|
| S | 1,000 | 100,000 | 1,000,000 | check scripts and endpoints, first rough numbers |
| M | 10,000 | 1,000,000 | 10,000,000 | main numbers; click data larger than Postgres RAM |
| L (optional) | 10,000 | 1,000,000 | 50,000,000 | retention and partitioning experiments |

### 3.3 Tables filled
`User`, `Plan`, `PlanLimit`, `Subscription`, `Url`, `Click`, `UrlStatsHourly`, `UrlStatsDaily`. All other tables stay empty.

### 3.4 Distributions (realistic, not uniform)
| Field | Distribution |
|---|---|
| Clicks per link | Zipf-like 80/20: about 1% of links get most clicks, many get none |
| Links per user | skewed: a few users own thousands, most own a handful |
| `clicked_at` | last 90 days, more in daytime hours, a few spikes |
| Country | IN 40%, US 20%, rest spread across ~20 countries |
| Device | mobile 60%, desktop 35%, tablet 5% |
| Browser | Chrome ~65%, Safari ~20%, others |
| Referrer | direct ~40%, then google, instagram, twitter, whatsapp, others |
| Bots | ~5–10% |
| Unique visitors | ~50–70% (`visitor_id` repeats) |
| Short codes | unique, 7 characters, Base62 |

### 3.5 Snapshot and reset
| Step | How |
|---|---|
| After seeding | a template database (`pburls_seed_s` / `pburls_seed_m`) and a `pg_dump` file on `D:\bench\` |
| Before every run | recreate `pburls_bench` from the template; `FLUSHALL` on Redis; restart the app containers |
| Short-code list for k6 | exported to CSV with each code's popularity, so k6 follows the same 80/20 pattern |

### 3.6 Seeding log
| Date | Stage | Rows (users / links / clicks) | Seeding time | Database size | Snapshot file |
|---|---|---|---|---|---|
| | | | | | |

---

## 4. Test method

### 4.1 Tools
| Tool | Used for |
|---|---|
| k6 | generating load, latency percentiles, req/s, error rate |
| `docker stats` | container CPU and memory |
| Postgres `pg_stat_statements`, `EXPLAIN (ANALYZE, BUFFERS)` | slowest queries and why |
| Redis `INFO`, `SLOWLOG` | ops/s, memory, slow commands |
| Prometheus metrics (`/metrics`) | cache hits, queue jobs, request timings |

### 4.2 Scenarios
| ID | Scenario | What it measures |
|---|---|---|
| T1 | `GET /r/:code`, codes picked with the 80/20 pattern | redirect req/s and latency, cache hit rate |
| T2 | worker under a click flood | clicks saved per second, queue backlog |
| T3 | analytics page: the 6 endpoints for hot and cold links | dashboard latency, database load |
| T4 | `POST /api/urls` | create-link latency and throughput |
| T5 | `GET /api/urls` for power users | list latency for large accounts |
| T6 | login / refresh | auth CPU cost |
| T7 | click → socket bell | live-update latency |
| T8 | T1 + T3 at the same time | does dashboard load slow down redirects? |

### 4.3 Load shape for each scenario
1. Smoke: 1 virtual user, 30 s (everything works?)
2. Baseline: fixed low rate, 2 min
3. Ramp: step up the rate until p95 > 100 ms or errors > 1%. That rate is the capacity.

### 4.4 Metrics recorded per run
| Layer | Metrics |
|---|---|
| k6 | req/s, p50, p95, p99, error % |
| App | redirect cache hit %, memory, event-loop lag |
| Queue | waiting jobs, clicks/s saved, click-to-saved delay |
| Postgres | CPU, active connections, pool wait, top queries, buffer cache hit ratio, IOPS |
| Redis | ops/s, memory, slowlog entries |
| Disk | bytes per click row, table and index sizes |

---

## 5. Hypotheses before testing

Found by reading the code before any measurement. Each one is confirmed or rejected in Section 6.

| ID | Hypothesis | Location | Planned fix | Expected effect | Result |
|---|---|---|---|---|---|
| H1 | Analytics endpoints run `GROUP BY` over raw clicks, so they slow down as clicks grow | `backend/src/services/analytics.service.js` (devices, browsers, platforms, referrers, geo, UTM) | covering index, or per-dimension daily totals updated by the worker | large drop in analytics p95 and Postgres CPU | pending |
| H2 | The repeat-visitor query groups all clicks of a link by `visitor_id` | `analytics.service.js:46` | index on `(url_id, visitor_id)` or compute in the worker | lower overview latency | pending |
| H3 | `redis.keys(...)` in the worker scans all of Redis on every click and blocks it | `backend/worker/index.js:366` | per-link set of cache keys, or a versioned cache key | higher worker clicks/s, fewer Redis slowlog entries | pending |
| H4 | `Url.short_code` has two identical indexes (`@unique` and `@@index`) | `backend/prisma/schema.prisma` | drop the `@@index` | cheaper link inserts, less disk | pending |
| H5 | `Click.url_id` has its own index although `(url_id, clicked_at)` covers it | `backend/prisma/schema.prisma` | drop the single-column index | faster click inserts, less disk | pending |
| H6 | The worker runs ~5–8 queries per click, one click at a time | `backend/worker/index.js` | batch inserts and totals updates | several times more clicks/s | pending |
| H7 | Prisma's default pool (threads × 2 + 1 per process) can exceed Postgres's 100 connections with several processes | `backend/src/config/prismaClient.js` | explicit `connection_limit` per role | no connection errors under load | pending |
| H8 | Default Postgres settings (`shared_buffers` 128 MB) are too small for 10M clicks | `docker-compose.yml` | tune `shared_buffers`, `effective_cache_size`, `work_mem`, `random_page_cost` | lower analytics latency | pending |
| H9 | With 2+ socket servers, every tab gets one bell per server | `backend/src/config/socket.js` + worker publish | worker uses `@socket.io/redis-emitter`, remove the `ws:url:*` subscription | exactly one bell per tab | pending (only matters once 2+ API servers run) |
| H10 | Dashboard load slows redirects because both run in the same process | `backend/src/app.js` | role split: redirect servers and an API server behind Nginx | flat redirect p95 under dashboard load | pending |
| H11 | Analytics reads compete with click writes on one database | Postgres | read replica for analytics and redirect cache misses | lower primary CPU | pending |

---

## 6. Stage log

Each stage uses this template.

```
### Stage N: <name>
Date:            
Commit:          
Data:            S / M (snapshot file)
Profile:         S / M
Goal:            
Change made:     (files and exact settings; "none" for a baseline)
Why:             (which hypothesis)
How tested:      (scenarios, load shape, number of runs)

Results (median of 3):
| Metric | Before | After | Change |
|---|---|---|---|

What we learned:
Decision:        keep / revert / follow-up
Run IDs in results.csv:
```

### Stage 0: Baseline
*Not run yet.*

---

## 7. Summary of measured improvements

Filled only from Section 6. Every row links to its stage.

| Area | Metric | Before | After | Change | Stage | Setup |
|---|---|---|---|---|---|---|
| | | | | | | |

### Capacity (back-of-envelope, using measured numbers)
| Input | Value | Source |
|---|---|---|
| Max redirect req/s (p95 < 100 ms, errors < 1%) | | Stage |
| Max worker clicks/s | | Stage |
| Max analytics req/s | | Stage |
| Bytes per click row (with indexes) | | Stage |
| Peak factor | 5× | assumption |
| Clicks per daily active user per day | 100 | assumption |
| Dashboard requests per daily active user per day | 50 | assumption |
| **Estimated daily active users** | | formula in Section 8 |

---

## 8. Formulas used

- Usable per day = capacity per second × 86,400 ÷ peak factor
- Daily active users (clicks) = usable clicks per day ÷ clicks per user per day
- Daily active users (dashboard) = usable dashboard requests per day ÷ dashboard requests per user per day
- Storage per user per day = clicks per user per day × bytes per click
- Disk-limited daily active users = usable disk ÷ (storage per user per day × retention days)
- Final estimate = the smallest of the limits above

---

## 9. Changes log

Every code or configuration change made for testing, kept or not.

| Date | Stage | File | Change | Kept? |
|---|---|---|---|---|
| | | | | |
