# PBURLS Performance & Load-Testing Report

A running record of every benchmark: how the data was seeded and stored, what was tested, what was changed, and what each change did to the numbers. Every number in this report was **measured**; anything not yet measured says **pending**.

- Started: 2026-11-27
- Code at start: commit `0e8e585` (branch `codex/validate-ec2-deployment-settings`)
- Raw results of every run: [results.csv](results.csv)

---

## Contents
1. [How to read this report](#1-how-to-read-this-report)
2. [Test environment](#2-test-environment)
3. [Rules every test follows](#3-rules-every-test-follows)
4. [Seeding plan: data, storage, snapshots](#4-seeding-plan-data-storage-snapshots)
5. [What is tested (scenarios)](#5-what-is-tested-scenarios)
6. [What is measured](#6-what-is-measured)
7. [Stage-by-stage log](#7-stage-by-stage-log)
8. [Change log](#8-change-log)
9. [Quantifiable results summary](#9-quantifiable-results-summary)
10. [Findings backlog](#10-findings-backlog)
11. [Resume bullets (measured only)](#11-resume-bullets-measured-only)
12. [Appendix: commands](#12-appendix-commands)

---

## 1. How to read this report
- **Section 7** is the diary: one block per stage, in order. Each block says what was set up, what was run, and what came out.
- **Section 8** lists every code, config or schema change, with the measured effect.
- **Section 9** is the one table to read if you only read one thing: before/after numbers for every improvement.
- **Section 10** is the list of problems found and not yet fixed.
- A result is only trusted after **3 runs**; the report shows the **median** run. All runs are kept in `results.csv`.

---

## 2. Test environment

### 2.1 Machine (measured 2026-11-26)
| Resource | Value |
|---|---|
| CPU | AMD Ryzen 5 5625U: 6 cores / 12 threads |
| RAM | 15.3 GB |
| Disk | WD SN530 NVMe SSD, 512 GB, split into C: (168 GB) and D: (308 GB) |
| OS | Windows 11, Docker Desktop on WSL2 |

### 2.2 Docker limits (`C:\Users\prash\.wslconfig`)
| Setting | Value |
|---|---|
| CPU | 8 threads |
| RAM | **6.5 GB** (+2 GB swap) from 2026-11-28 (E2). History: 6 GB → 7.5 GB (E1; stalls first blamed on it, F25, but the real cause was sleep, rule 12) → 6.5 GB. Split of the 15.3 GB laptop: Docker 6.5 GB, Windows keeps ~8.8 GB (needs ~6.5–7 GB: system ~3, VS Code 1.5–2, Claude 0.5–1, spare ~1.5). Container limits unchanged, so results stay comparable. Backup of the original: `.wslconfig.bak-6GB` |
| Data disk | `D:\DockerDesktop\wsl\disk\docker_data.vhdx` (all Postgres and Redis data lives here, on D:) |

### 2.3 Production target being simulated
| | Value |
|---|---|
| Instance | AWS EC2 t3.small: 2 vCPU (1 physical core), 2 GB RAM, burstable (20% baseline) |
| Disk | gp3: 3,000 IOPS, 125 MB/s |

### 2.4 Benchmark profiles
**Decision (2026-11-27):** the main profile is **P ("local max")**: as much as this laptop can give the app with a safety margin. The production server will be bought at this size, so local results describe the real server. Profile S (one t3.small) is kept for comparison.

#### How the profile P budget was worked out (measured 2026-11-27)
| Resource | Laptop total | Kept for Windows while testing | Kept for k6 | Safety margin | **Budget for the app** |
|---|---|---|---|---|---|
| CPU | 12 threads (6 cores) | ~2 threads (OS, VS Code, Claude) | ~2 threads | 2 threads | **6 CPUs** |
| RAM | 15.3 GB (4.3 GB free with dev stack + apps running) | ~7.6 GB (OS ~3, VS Code ~1.9, Claude ~0.9, compression/services ~1.8; Chrome closed) | ~0.7 GB | ~1 GB | **~5 GB** inside the 6 GB Docker limit (~0.5 GB of the VM goes to Linux itself) |
| Disk | D: 207 GB free | — | — | keep ≥ 100 GB free on D: | **100 GB** on D: |

Docker's own limit (`.wslconfig`: 8 threads / 6 GB) already covers this budget, so it was **not changed**.

#### Profiles
| Profile | Total CPU | Total RAM | Disk | Purpose | How to select |
|---|---|---|---|---|---|
| **P (default)** | **5.5** of a 6 budget | **4.4 GB** of a 5 GB budget | 100 GB on D: | local max; the size to buy for production | default in `compose.bench.yml` |
| **S** | 2.0 | ~2 GB | — | one AWS t3.small (production today), for comparison | add `--env-file bench/profile-s.env` |

#### Per-container split for profile P
Set in [`compose.bench.yml`](../../compose.bench.yml); every value can be changed per run with a `BENCH_*` variable. RAM limits are hard limits with no swap.

| Container | CPU | RAM | Inside the container | Why this size |
|---|---|---|---|---|
| postgres + pgvector | **2.0** | **2 GB** | `shared_buffers` 512 MB, `effective_cache_size` 1.5 GB, `work_mem` 16 MB, `maintenance_work_mem` 256 MB, `max_connections` 100 | the database does the heaviest work (analytics GROUP BY, click inserts); 25% of RAM for its own cache, the rest for the OS file cache and connections |
| backend (redirect + API + sockets) | **1.5** | **1 GB** | Node heap capped at 768 MB | one Node process runs JavaScript on ~1 thread; 1.5 leaves room for garbage collection, TLS-free I/O and bcrypt threads. More CPU would be wasted on a single process (see note) |
| worker | **1.0** | **768 MB** | Node heap capped at 512 MB | 5 click jobs at a time; mostly waits on Postgres and Redis |
| redis | **0.5** | **512 MB** | `maxmemory` 384 MB, `noeviction`, AOF every second (same as production) | cache + queue + Pub/Sub; BullMQ jobs must never be evicted |
| nginx + built frontend | **0.5** | **128 MB** | | forwards every request, keeps connections to the backend |
| **Total** | **5.5** | **4.38 GB** | | 0.5 CPU and ~0.6 GB left unallocated as extra margin |
| k6 (load generator) | outside the limits, on Windows (~2 threads) | | | must not take CPU from the app |
| *Monitoring, added in Stage 0 step 6 ([`compose.bench-obs.yml`](../../compose.bench-obs.yml)):* | | | | |
| prometheus (stores all numbers, 1 year / max 20 GB) | **0.5** | **384 MB** | idle ~1–2% CPU, ~105–120 MB | Alloy and k6 write to it |
| grafana 11.6 (dashboards, marks) | **0.5** | **384 MB** | idle ~80 MB, ~115 MB after capturing a run | needed for the Grafana screenshots (rule 11). Uses its full 0.5 CPU while capturing, so captures are never taken during a run |
| alloy (collector) | **0.25** | **256 MB** | idle ~2–6% CPU, ~150–190 MB | collects metrics every 5–10 s |
| **Total with monitoring** | **6.75** (limits) | **5.40 GB** | | the app's 5.5 CPU / 4.38 GB are unchanged |

**Why the Docker VM was not raised to 7 GB for monitoring (decision 2026-11-27):** with the VM using 1.7 GB, Windows had only 5.3 GB free. If the VM were allowed 7 GB and filled up under load, Windows would be left with about 0 GB. So the VM stays at 6 GB and monitoring uses the margin that was left unallocated (above). CPU limits now add up to 6.75 on paper; they are ceilings, not reservations, and monitoring's real use is shown in Grafana's own container panels. During every run the "Memory used as a fraction of the container's limit" panel is checked; any out-of-memory kill is written in the run's notes.

**Note on the backend:** a single Node process cannot use more than about 1–1.5 CPUs, however much it is given. If the backend becomes the bottleneck while CPU is still free, the fix is **more backend copies** (Stage 5), not a bigger limit. That is expected to be a finding of the baseline.

During **seeding only**, Postgres gets extra room (`BENCH_DB_CPUS=4`, `BENCH_DB_MEM=3g`, with the other containers stopped) so millions of rows load in minutes. Measured runs always use the profile values.

#### What this means for buying the production server
Cloud servers come in fixed sizes, so the purchase is the nearest size that is **at least** as large as the tested profile in every dimension:

| Tested (profile P) | Nearest AWS sizes | Notes |
|---|---|---|
| 5.5 CPU / 4.4 GB / 100 GB | **c6i.2xlarge** or **c7g.2xlarge** (8 vCPU / 16 GB) + 100 GB gp3 | covers both CPU and RAM; more than tested, so capacity is at least what was measured |
| | c6i.xlarge / c7g.xlarge (4 vCPU / 8 GB) | cheaper, but has **less CPU** than tested; measured capacity would not be guaranteed |

Two caveats, checked before buying:
1. **A laptop thread is not the same speed as a cloud vCPU.** One calibration run on the chosen instance type (section 2.8) gives the real factor.
2. **Disk speed differs:** the laptop's NVMe is much faster than gp3 (3,000 IOPS by default). The report notes whether any result depends on disk speed, and gp3 IOPS can be raised when buying.

### 2.5 What runs where
| Component | Day-to-day development | During benchmark runs | Resource limit applies? |
|---|---|---|---|
| backend (Express + Socket.IO) | **Windows**, `npm run dev` (nodemon, `NODE_ENV=development`) | **Docker**, `node server.js`, `NODE_ENV=production` | dev: no limit · bench: per-container limit |
| worker (BullMQ) | **Windows**, `npm run dev` | **Docker**, `node worker/index.js` | dev: no limit · bench: per-container limit |
| frontend | **Windows**, Vite dev server | **Docker**, built files served by Nginx | dev: no limit · bench: per-container limit |
| Nginx | not used in dev | **Docker** | bench: per-container limit |
| Postgres 15 + pgvector 0.8.7 | **Docker** (`pburls_db`, dev data) | **Docker**, separate container `pburls-bench-db-1`, database `pburls_bench` | dev: Docker VM limit (8 threads / 6 GB) · bench P: 2 CPU / 2 GB |
| Redis | **Docker** (`pburls_redis`) | **Docker**, separate container `pburls-bench-redis-1` | dev: Docker VM limit · bench P: 0.5 CPU / 512 MB |
| Grafana + Prometheus | **Docker**, one `lgtm` container (`pburls-lgtm-1`, stopped during tests) | **Docker**, separate `pburls-bench-prometheus-1` and `pburls-bench-grafana-1` (Grafana 11.6), on during every run | dev: 2 GB · bench: 0.5 CPU / 384 MB each |
| alloy (collector) | **Docker** | **Docker**, `pburls-bench-alloy-1`, own config [`bench/obs/bench.alloy`](../../bench/obs/bench.alloy), on during every run | dev: 0.5 CPU / 384 MB · bench: 0.25 CPU / 256 MB |
| k6 (load generator) | — | **Windows**, outside all limits (`D:\pburls-tools.S5j6iW\k6-v2.3.0-windows-amd64\k6.exe`) | none |
| VS Code, browsers, other apps | Windows | Windows (closed where possible) | none |

The benchmark stack is a **separate Compose project** (`pburls-bench`) with its own containers, volumes and network. The dev containers (`pburls_db`, `pburls_redis`) are stopped during measured runs so they don't share CPU or RAM, and dev data is never touched.

Benchmark ports (all bound to 127.0.0.1 only):
| Port | Service |
|---|---|
| 8080 | Nginx (the entry point k6 uses) |
| 5436 | benchmark Postgres |
| 6380 | benchmark Redis |
| 9466 / 9467 | backend / worker Prometheus metrics |
| 3002 | bench Grafana: http://127.0.0.1:3002 (opens on "PBUrls · Bench run") |
| 4328 | bench Prometheus (k6 sends its results to `/api/v1/otlp/v1/metrics`) |
| 12346 | bench Alloy status page |

Other containers on this machine that are **not** part of the project and stay stopped during tests: `fitzone_mongodb`, `fitzone_mongo_express`, `redisx-grafana`, `redisx-prometheus`, and old `pburls-grafana`, `pburls-prometheus`, `pburls-jaeger`, `pburls-otel-collector`.

### 2.6 Where data and files are stored
| Item | Drive | Path |
|---|---|---|
| Postgres, Redis and all Docker data | **D:** | `D:\DockerDesktop\wsl\disk\docker_data.vhdx` (31.3 GB on 2026-11-27) |
| Benchmark Postgres / Redis data | **D:** | named volumes `pburls-bench_bench_pg_data`, `pburls-bench_bench_redis_data` (inside the `.vhdx` above) |
| Database snapshots | **D:** | template databases `pburls_seed_<stage>` in the bench Postgres, and `pg_dump` files in the Docker volume `pburls-bench_bench_dumps` (both inside the `.vhdx` above). `D:\bench\dumps\seed-S.dump` is an extra copy |
| k6 short-code lists | **D:** | `D:\bench\codes\` |
| Raw k6 output | **D:** | `D:\bench\k6-output\` |
| Run logs | **D:** | `D:\bench\logs\` |
| GeoIP database (read-only input, 48 MB) | **D:** | `D:\bench\geoip\GeoLite2-City.mmdb` (copied from `backend\data\`) |
| Project code, `node_modules` | C: | `C:\Users\prash\OneDrive\Desktop\url_shortner` (inside OneDrive) |
| npm, pip, C++ caches | D: | `D:\DevCache\` (junctions from C:) |
| Report and results | C: (in the repo) | `docs\benchmarks\` |

### 2.7 Environment snapshot at report start (2026-11-27)
| Item | Value |
|---|---|
| Commit | `0e8e585` (uncommitted changes present) |
| CPU | 6 cores / 12 threads, 2% busy |
| RAM | 15.3 GB total, 9.4 GB used, **5.9 GB free** |
| Disk C: | **18.1 GB free** of 167.7 GB (down from 37 GB on 2026-11-26: the page file grew from 11.3 to 15.3 GB, and a Windows Update download takes 7.2 GB in `C:\Windows\SoftwareDistribution`) |
| Disk D: | **207.1 GB free** of 307.6 GB |
| Docker data disk | 31.3 GB |
| Docker limits | 8 CPUs, 5.79 GiB RAM |
| Versions | Windows 11 (10.0.22631), Docker 29.6.1, Node v24.14.0, npm 11.9.0, k6 v2.3.0 (not on PATH; see 2.5) |
| Containers running | `pburls_db`, `pburls_redis`, `lgtm`, `alloy` (all healthy) |
| Project processes on Windows | none (backend and worker not running) |

Each stage in section 7 records its own snapshot, made with `docs\benchmarks\env-snapshot.ps1`.

### 2.8 Calibration against real AWS
| Item | Value |
|---|---|
| Real t3.small run (same k6 script) | pending |
| Local profile S result | pending |
| Measured conversion factor (real ÷ local) | pending |

---

## 3. Rules every test follows
1. **Production mode:** `NODE_ENV=production`, plain `node` (no nodemon), built frontend served by Nginx.
2. **Everything under test runs in Docker with limits:** backend, worker, Postgres, Redis, Nginx.
3. **Same starting data every run:** restore the snapshot and flush Redis before each run.
4. **One change at a time.** Run before and after on identical data and load.
5. **3 runs per measurement; keep the median.** Every run is logged in `results.csv`, including bad ones.
6. **Quiet laptop:** close heavy apps; at least 4 GB RAM free on Windows before starting.
7. **Monitoring stack (lgtm/alloy):** needed for the Grafana screenshots (rule 11), but it uses CPU and RAM inside the same Docker VM. From Stage 1 on it is **on during every run**, with fixed limits (Prometheus and Grafana 0.5 CPU / 384 MB each, alloy 0.25 CPU / 256 MB, section 2.4) outside the app's limits, and collects metrics only (no traces or logs, so the app does no extra work: it produces its metrics whether or not anyone collects them).
8. **Write down every run's conditions:** commit, profile, data stage, scenario, load.
9. **All data goes on D:, never C:.** Postgres, the replica, Redis and every other container's data live in Docker's data disk (`D:\DockerDesktop\wsl\disk\docker_data.vhdx`). Snapshots, k6 short-code lists and raw k6 output go in `D:\bench\`. Only the report, `results.csv` and scripts stay in the repo. Before each stage, confirm `docker info` still shows the data disk on D:.
10. **Record the environment at the start of every stage:** run `docs\benchmarks\env-snapshot.ps1` and paste its output into that stage's "Environment at start" block (free CPU, RAM and disk, Docker limits, which containers run, which processes run outside Docker).
11. **Grafana screenshots as proof (user requirement, 2026-11-27).** During and after every measured run, the user is told exactly when to take screenshots, which dashboard, which panels and which time range. The screenshots are saved in `docs/benchmarks/screenshots/<stage>/<run-label>-<panel>.png` and linked from that run's entry in the stage log. Every number quoted in sections 9 and 11 must have a k6 summary file and a screenshot behind it.
12. **Laptop awake and on the charger (added 2026-11-28).** Check runs 1 and 2 froze because the laptop went to sleep (Modern Standby) on battery. Before every measured run: charger connected, power mode on best performance, screen-off and sleep set to never; restore the normal settings afterwards.

---

## 4. Seeding plan: data, storage, snapshots

### 4.1 Stages
| Stage | Users | Links | Clicks | Approx. disk | Purpose | Status |
|---|---|---|---|---|---|---|
| **S** | 1,000 | 100,000 | 1,000,000 | 0.7 GB (measured) | check scripts and endpoints work; first rough numbers | **done** (2026-11-27) |
| **M** | 10,000 | 1,000,000 | 10,000,000 | 6.8 GB (measured) | main numbers: data larger than Postgres RAM | **done** (2026-11-27) |
| **L** (optional) | 10,000 | 1,000,000 | 50,000,000 | ~30–50 GB | retention and partitioning experiments | not planned yet |

### 4.2 Tables filled (6 of 34)
| Table | Filled how |
|---|---|
| `User` | generated; a few power users own many links, most own a few |
| `Plan`, `PlanLimit`, `Subscription` | minimal; most users on the free plan |
| `Url` | generated; unique 7-character Base62 short codes |
| `Click` | generated in bulk with SQL (`generate_series`) |
| `UrlStatsHourly`, `UrlStatsDaily` | **computed from `Click`** with `INSERT … SELECT … GROUP BY`, so totals always match |
| All other tables | not filled (not used by the load tests) |

### 4.3 How the random data is shaped (realistic, not uniform)
| Field | Distribution |
|---|---|
| Clicks per link | Zipf-like 80/20: ~1% of links get most clicks; many links get none |
| `clicked_at` | last 90 days, more in daytime hours, a few spikes |
| `country` | weighted (IN ~40%, US ~20%, then GB, DE, BR, …) |
| `device_type` | mobile ~60%, desktop ~35%, tablet ~5% |
| `browser` / `operating_system` | Chrome ~65%, Safari ~20%, others; OS consistent with device |
| `referer_host` | direct ~40%, google, instagram, twitter, whatsapp, … |
| `is_bot` | ~5–10% |
| `is_unique` | ~50–70% (`visitor_id` repeats) |

### 4.4 Where the data lives
| Item | Location |
|---|---|
| Benchmark database | `pburls_bench` in its own container `pburls-bench-db-1` (separate from the dev database and dev container) |
| Physical storage | Docker data disk on **D:** (`docker_data.vhdx`), volume `pburls-bench_bench_pg_data` |
| Snapshot files | `D:\bench\dumps\seed-S.dump`, `D:\bench\dumps\seed-M.dump` |
| Short-code list for k6 | `D:\bench\codes\codes-S.csv`, `D:\bench\codes\codes-M.csv` (with popularity weights) |

### 4.5 Snapshot and reset
- After seeding: `pg_dump -Fc` to `D:\bench\seed-<stage>.dump`, plus a template database `pburls_seed_<stage>` for fast resets.
- Before every run: recreate `pburls_bench` from the template (seconds), `FLUSHALL` Redis, wait for the app to be healthy.

### 4.6 Seeding record
| Stage | Date | Seed time | Rows (users / links / clicks) | Click table + indexes | Bytes per click | Database size | Notes |
|---|---|---|---|---|---|---|---|
| S | 2026-11-27 18:12 | **49 s** (profile P Postgres: 2 CPU / 2 GB) | 1,000 / 100,000 / 1,000,000 | 469 MB (table 388 MB + 4 indexes 81 MB) | **492** | 693 MB | seed 42, 90 days; plans match link counts (re-seed, step 4); first clean seed 48 s |
| M | 2026-11-27 19:06–19:52 | **~43 min** to commit + 76 s clean-up (Postgres given 4 CPU / 3 GB for seeding only) | 10,000 / 1,000,000 / 10,000,000 | 4,706 MB (table 3,889 MB + indexes 817 MB) | **493** | 6,845 MB | seed 42, 90 days; first run's clean-up failed (F21), data was already committed; finished separately |

#### How seeding works ([`bench/seed.sql`](../../bench/seed.sql), run by [`bench/seed.ps1`](../../bench/seed.ps1))
1. Refuses to run on any database except `pburls_bench`.
2. Runs as **one transaction**: an interrupted run rolls back completely.
3. Empties the seeded tables (plans and schema stay), then inserts users (+ subscriptions), links, clicks.
4. Drops Click's secondary indexes before the bulk insert and rebuilds them after, using the definitions read from the live schema (and stops if they are missing).
5. Computes hourly and daily totals **from the clicks**, with the worker's rules (bots excluded from total and unique, UTC buckets), so totals always match.
6. `VACUUM ANALYZE` so Postgres has fresh statistics.
7. Exports `D:\bench\codes\codes-<stage>.csv`: every short code with its click count and owner, most-clicked first (k6 uses it to hit links in the same 80/20 shape).

Same `-Seed` value → identical data, so before/after runs use exactly the same rows. Seeded users log in with the test-only password `BenchLoad#2026` (bcrypt cost 10, same as the app); emails are `bench<N>@bench.pburls.test`.

#### Stage S data shape (measured after seeding)
| Measure | Planned | Measured |
|---|---|---|
| Links with at least one click | many links get none | 90,493 of 100,000 (90.5%) |
| Top 1% of links' share of clicks | ~50% | **52.8%** |
| Top 20% of links' share of clicks | ~80% | **81.1%** |
| Clicks on the single most popular link | | **202,046** (20% of all; the "viral link" case for analytics tests) |
| Bots | 5–10% | 7.0% |
| Unique visitors | 50–70% | 60.0% |
| Mobile | ~60% | 61.0% |
| India | ~40% | 40.0% |
| Hourly / daily rollup rows | | 689,923 / 505,055 |
| Plans (users) | fit each user's link count | 421 free / 350 starter / 224 pro / 5 business; **0 users over their plan's link limit** (stage S averages 100 links per user, so most users need a paid plan) |
| Hot link owner | | `bench1@bench.pburls.test`, business plan, 10,066 links |

#### Stage M data shape (measured after seeding)
| Measure | Stage S | **Stage M** |
|---|---|---|
| Users / links / clicks | 1,000 / 100,000 / 1,000,000 | **10,000 / 1,000,000 / 10,000,000** |
| Links with at least one click | 90.5% | 90.6% (905,966) |
| Top 1% / top 20% of links' share of clicks | 52.8% / 81.1% | **52.8% / 81.1%** (same shape) |
| Clicks on the single most popular link | 202,046 | **1,466,777** (14.7% of all) |
| Bots / unique / mobile / India | 7.0 / 60.0 / 61.0 / 40.0 % | 7.0 / 60.0 / 61.0 / 40.0 % |
| Hourly / daily rollup rows | 689,923 / 505,055 | 6,901,828 / 5,055,730 |
| Plans free / starter / pro / business | 421 / 350 / 224 / 5 | 4,054 / 3,418 / 2,439 / 89; 0 users over their limit |
| Bytes per click (table + indexes) | 492 | 493 |
| Database size | 693 MB | **6,845 MB**: about 3.4× Postgres's 2 GB RAM, so queries must read from disk as in production |
| Hot link owner | `bench1` (business) | `bench1983@bench.pburls.test` |
| Code list for k6 | `codes-S.csv` (100,001 lines) | `codes-M.csv` (1,000,001 lines, 78 MB; export 34 s) |

#### Index sizes after seeding stage S
| Index | Size | Note |
|---|---|---|
| `Click_pkey` | 21 MB | |
| `Click_clicked_at_idx` | 21 MB | |
| `Click_url_id_clicked_at_idx` | 30 MB | |
| `Click_url_id_idx` | 8.8 MB | redundant (F3); small because Postgres de-duplicates repeated keys, so F3's gain is mostly on insert cost, not disk |
| `Url_short_code_key` + `idx_urls_short_code` | 3.0 MB + 3.0 MB | identical pair (F2) |

---

## 5. What is tested (scenarios)
| # | Scenario | Endpoint / flow | Main question |
|---|---|---|---|
| T1 | Redirect | `GET /r/:code` (80/20 link popularity) | max req/s at p95 < 100 ms and errors < 1% |
| T2 | Click ingestion | queue → worker → Postgres | worker clicks/s; does the backlog keep up? |
| T3 | Analytics page | the 6 `/api/analytics/:id/*` calls for hot and cold links | p95 per endpoint; DB time |
| T4 | Create link | `POST /api/urls` | write throughput, p95 |
| T5 | My links list | `GET /api/urls` for small and power users | p95 vs number of links |
| T6 | Login | `POST /api/auth/login` | CPU cost (bcrypt), req/s |
| T7 | Live update | click → `click-tick` received in browser | end-to-end latency |
| T8 | Mixed load | redirects + dashboards at the same time | does dashboard load slow redirects? |

### Load shape for each scenario
1. **Smoke:** 1 virtual user, 30 s: everything works?
2. **Baseline:** a fixed low rate (~50 req/s), 2 min.
3. **Ramp:** step up until p95 > 100 ms or errors > 1%. The last good step is the **capacity**.
4. **Soak** (selected scenarios): capacity × 0.7 for 30 min, to check memory leaks and queue drift.

---

## 6. What is measured
| Layer | Metrics |
|---|---|
| k6 | req/s, p50 / p95 / p99 latency, error %, data transferred |
| App | redirect cache hit %, event-loop lag, memory (RSS), CPU |
| Queue | waiting jobs (backlog), worker clicks/s, click → saved time |
| Postgres | CPU, active connections, pool wait time, top queries (`pg_stat_statements`), buffer cache hit ratio, IOPS, table and index sizes |
| Redis | ops/s, memory, slowlog entries, connected clients |
| Sockets | open connections, bells delivered per tab per click |

### Database connection budget
Postgres allows **100 connections** (`max_connections`). Reading the code showed that **one backend process opens up to 5 separate pools**, not one:

| Process | Pool | Defined in | Max connections | How it's set |
|---|---|---|---|---|
| backend | main Prisma client | `src/config/prismaClient.js` | **10** | `connection_limit=10` in `DATABASE_URL` (profile S: 8) |
| backend | a **second** Prisma client (analytics) | `src/services/analytics.service.js` | **10** | same URL, so same limit (see F11) |
| backend | `pg` pool (url repository, analytics controller, quotas, tracking) | `src/config/db.js` | **10** | `pg` default; no setting exists yet |
| backend | assistant read-only pool | `src/assistant/generation/runtime.js` | 3 | hard-coded; opens only when the assistant is used |
| backend | assistant knowledge pool | `src/assistant/index.js` | 2 | hard-coded; opens only when the assistant is used |
| **backend total** | | | **35** | (profile S: 31) |
| worker | Prisma client | `worker/index.js` | **12** | `connection_limit=12` (5 jobs at a time × ~2 queries, plus room) (profile S: 10) |
| migrate (one-off), psql, pg_dump | | | ~5 | |
| **Total (profile P)** | | | **~52 of 100** | leaves room for a second backend copy later (Stage 5: +35 → ~87) |

**Why not more connections:** Postgres has 2 CPUs in profile P. It runs best with roughly 2–4 × its cores of queries actually running at once (about 4–8). Extra connections only wait inside Postgres and use memory (~5–10 MB each). The pool limits are a ceiling, not connections opened up front.

Prisma's default without `connection_limit` is (CPU threads × 2 + 1) per client: **17 each** inside an 8-thread container, so the backend alone could open ~49 connections and two backend copies plus a worker would pass 100.

**Redis connections** (limit 10,000, so not a concern): backend ~8 (cache, rate limiter, BullMQ producer, Socket.IO adapter pub + sub, the `ws:url:*` subscriber, auth/session helpers); worker ~6 (BullMQ workers for 3 queues, publisher, cache).

### Settings changed only for the benchmark stack
| Setting | Normal | Benchmark | Why |
|---|---|---|---|
| `REDIRECT_RATE_LIMIT_MAX` | 100 per minute per IP | 100,000,000 | k6 sends everything from one IP |
| Nginx `limit_req` zone for `/r/` (C20) | 100 per minute per IP | 100,000 per second ([`bench/nginx/01-pburls-limits.conf`](../../bench/nginx/01-pburls-limits.conf)) | same; the limit still runs, so its cost is measured |
| `CREATE_URL_RATE_LIMIT_MAX` | 100 per day per IP | 100,000,000 | same |
| Login limiter | 10 per window | unchanged (hard-coded) | T6 login test must stay under it or use many IPs; noted in that test |
| `OTEL_SDK_DISABLED` | false in production | true | tracing overhead measured separately, not mixed into the baseline |
| `ASSISTANT_KNOWLEDGE_AUTO_SYNC` | true | false | no embedding API calls or costs during tests |
| `DISABLE_CHILD_WORKER` | true | true | the worker runs as its own container, never forked by the backend |

---

## 7. Stage-by-stage log

Every stage block has the same parts:
- **Environment at start:** output of `env-snapshot.ps1` (resources free, Docker limits, what runs in and out of Docker).
- **Runtime layout:** which components ran in Docker, with which limits, and which ran on Windows.
- **Data:** seed stage and snapshot used.
- **What was run**, **results**, **bottleneck observed**, **changes made** (with links to section 8).

### Stage 0: Benchmark setup
- **Goal:** benchmark mode (limits, production mode), seed scripts, k6 scripts, snapshot/reset script.
- **Environment at start:** see section 2.7
- **Files added:** `docs/benchmarks/PERFORMANCE_REPORT.md`, `docs/benchmarks/results.csv`, `docs/benchmarks/env-snapshot.ps1`, `compose.bench.yml`; seed, reset and k6 scripts pending
- **Done so far (2026-11-27):**
  1. **Resources decided and written into `compose.bench.yml`:** first sized as one t3.small (profile S); then, on the decision to buy production at the size this laptop can give, re-sized to **profile P: 5.5 CPU / 4.4 GB / 100 GB on D:** from a measured budget of 6 CPU / 5 GB with a safety margin. Profile S kept in `bench/profile-s.env`. No swap, Node heap caps, Postgres memory settings, Redis `maxmemory` + `noeviction` (section 2.4).
  2. **Database connections counted and capped:** found 5 pools in the backend (F11, F12); Prisma pools capped at 10 (backend) and 12 (worker); total ~52 of Postgres's 100 (section 6).
  3. **Storage:** separate `pburls-bench` project with its own volumes inside Docker's disk on D:; `D:\bench\{dumps,codes,k6-output,logs,geoip}` created; GeoIP copied to D: (section 2.6).
  4. **Benchmark-only settings:** rate limits raised for k6, tracing and assistant sync off (section 6).
  5. `docker compose config` validated the file. **Not started yet**, and no application code was changed.
- **Runtime layout:** see section 2.5.

#### Step 1: first start of the benchmark stack (2026-11-27, 17:35–17:45)
**Environment at start (17:35):** CPU 3% busy · RAM 15.3 GB total, **5.4 GB free** · C: 18.0 GB free · D: 207.0 GB free · Docker data disk 31.3 GB · Docker limits 8 CPUs / 5.8 GB · Chrome closed; VS Code (1.8 GB) and Edge (0.3 GB) open · containers running: dev `pburls_db`, `pburls_redis`, `lgtm`, `alloy` · no project processes on Windows.

**What was done, and why:**
| # | Action | Why |
|---|---|---|
| 1 | Stopped the dev containers (`pburls_db`, `pburls_redis`, `lgtm`, `alloy`); not deleted | free their CPU/RAM (lgtm alone used 1 GB) and keep dev data untouched |
| 2 | Built 4 images: backend runtime (682 MB), migration (production tooling), frontend + Nginx (25 MB) | production mode: the same images production runs |
| 3 | Started the stack: Postgres, Redis, migration (one-off), backend, worker, Nginx | |
| 4 | Checked every service and endpoint | prove the empty stack works before adding data |

**Problems hit on the way, and the fixes (all limited to the benchmark setup):**
| Problem | Cause | Fix |
|---|---|---|
| Build failed: `invalid file request src/analytics/queue.js` | the project is inside OneDrive; **55 files were OneDrive "online-only"** and Docker's builder refuses any OneDrive-managed file, even after downloading (F17) | build from a plain copy at `D:\bench\src` made by `bench/sync-src.ps1` (6.6 MB; run before each build). Also pinned `backend/` and `frontend/` as "always keep on this device" in OneDrive |
| Migration failed: `Can't write to /app/node_modules/@prisma/engines` | `.env.development` sets `PRISMA_CLI_BINARY_TARGETS` to Windows for native dev; inside the Linux container Prisma tried to download Windows engines (F16) | benchmark env sets `PRISMA_CLI_BINARY_TARGETS=debian-openssl-3.0.x`; switched the migrate service to the production migration image (`scripts/migrate.mjs`) |
| Migration refused to start in production mode | the app's production config check (good): short JWT secret, email bypass on, localhost URLs | test-only values: random 64-character `JWT_SECRET` in `D:\bench\bench.env` (outside the repo, never committed), `BYPASS_EMAIL_ERROR=false`, `BASE_URL`/`CLIENT_URL` = `https://bench.pburls.test` (`.test` is a reserved, non-public domain) |

**Checks after start (17:41):**
| Check | Result |
|---|---|
| Services | db, redis, backend, nginx **healthy**; worker running; migrate exited 0 |
| `GET /healthz` via Nginx (port 8080) | 200 |
| `GET /api/plans` via Nginx | 200 (plans seeded by the migration) |
| Backend / worker metrics (9466 / 9467) | 200 |
| Database | 35 tables; `max_connections` 100, `shared_buffers` 512 MB, `work_mem` 16 MB applied; 7 connections open at idle |
| GeoIP | loaded in backend and worker |

**Resource use with the empty stack (17:41):**
| Container | CPU | Memory used / limit |
|---|---|---|
| backend | 0.5% | 264 MB / 1 GB |
| worker | 10.5% (startup jobs) | 243 MB / 768 MB |
| postgres | 0.2% | 83 MB / 2 GB |
| redis | 0.2% | 16 MB / 512 MB |
| nginx | 0.0% | 9 MB / 128 MB |
| **Total** | | **~615 MB** of 4.38 GB allowed |

Windows free RAM fell to 2.2 GB right after the build, because the Docker VM kept 4.3 GB of build-time file cache. Clearing the VM's cache brought it back to **3.7 GB free** (Docker VM 3.3 GB). Before measured runs, the VM cache is cleared the same way so Windows has ≥ 4 GB free.

**Found during this step:** F15 (link health check), F16, F17 (see section 10).

- **Status:** step 1 done.

#### Step 2: seed stage S (2026-11-27, 17:46–17:56)
**Environment at start (17:53):** CPU 1% busy · RAM **4.6 GB free** · C: 17.8 GB free · D: 205.7 GB free · Docker data disk 32.7 GB · Docker VM 2.3 GB in use (cache cleared first) · bench stack running at profile P · dev containers stopped · VS Code and Edge open.

**What was done, and why:**
| # | Action | Why |
|---|---|---|
| 1 | Added `LINK_HEALTH_CHECK_ENABLED` to the worker (default on; off in the bench stack). Change **C3** | F15: otherwise the worker would request every seeded link's destination on each start, and load all links into memory |
| 2 | Wrote `bench/seed.sql` + `bench/seed.ps1` | repeatable, realistic data (section 4.6) |
| 3 | Seeded stage S and exported the k6 code list | data for steps 3–4 and the first measurements |

**Problems hit, and the fixes:**
| Problem | Cause | Fix |
|---|---|---|
| First seed attempt stopped at a harmless Postgres NOTICE | Windows PowerShell 5 treats any text a native tool writes to stderr as an error | notices silenced in the SQL (`client_min_messages = warning`); the wrapper now relies on psql's exit code |
| After the second attempt, `Click` had **lost its 3 secondary indexes** | the stopped first attempt kept running inside the container, dropped the indexes, and died before rebuilding them; the next run found nothing to rebuild | indexes restored exactly as the migrations define them; the seed now runs as **one transaction** and refuses to start if Click's indexes are missing. Stage S was then re-seeded from scratch; the 48 s above is that clean run |
| Code-list export failed | Windows PowerShell 5 strips the double quotes Postgres needs around `"Url"` in arguments | the query is sent on stdin instead |

**Result:** see section 4.6 (48 s; 492 bytes per click; data shape as planned).

- **Status:** step 2 done.

#### Step 3: snapshot and reset (2026-11-27, 17:58–18:30)
**Environment:** same machine state as step 2; bench stack at profile P; stage S data loaded.

**What was done, and why:**
| # | Action | Why |
|---|---|---|
| 1 | [`bench/snapshot.ps1`](../../bench/snapshot.ps1): stops backend + worker, copies `pburls_bench` into a **template database** `pburls_seed_s`, writes a `pg_dump` backup, restarts | every test must start from identical data; the template makes resets take seconds |
| 2 | [`bench/reset.ps1`](../../bench/reset.ps1): stops backend + worker → drops and recreates `pburls_bench` from the template → `FLUSHALL` Redis and reset its stats → reset `pg_stat_statements` → starts backend + worker → waits until the backend is healthy and the worker is listening → clears the Docker VM file cache | one command before every run; nothing left over from the previous run (data, cache, queue, query stats) |
| 3 | Tested the reset twice | prove it works |

**Results:**
| Item | Result |
|---|---|
| Template database `pburls_seed_s` | created in seconds |
| `pg_dump` backup of stage S | **56 MB** (compressed from 693 MB); valid: all 35 tables listed by `pg_restore -l` |
| **Reset time** | **18 s** (both tests); after reset: 100,000 links, 1,000,000 clicks, Redis empty, query stats cleared, backend healthy, worker listening |

**Problem hit, and the fix:**
| Problem | Cause | Fix |
|---|---|---|
| The dump took **18 minutes** for 56 MB | it was written to `D:\bench\dumps` through Docker's Windows folder share, which is very slow for writes from Linux | dumps now go to a Docker volume `bench_dumps` (still inside Docker's disk on D:). The stage S dump was copied into it. Expected to be many times faster; measured on the stage M snapshot |

Storage for this stage: template database (~0.7 GB) and dump (56 MB) both inside `D:\DockerDesktop\wsl\disk\docker_data.vhdx`; a copy of the S dump also at `D:\bench\dumps\seed-S.dump`.

- **Status:** step 3 done.

#### Step 4: k6 smoke test (2026-11-27, 18:00–18:25)
**Environment:** bench stack at profile P, stage S data (reset before the run), dev containers stopped, VS Code and Edge open, k6 v2.3.0 on Windows.

**Fix needed before the smoke test: plans did not match link counts.** The first stage S seed gave plans at random, so free users (limit 50 links) owned on average 104 links and the hot link's owner was on the free plan. Free plans see only 7 days of analytics and get **no** geo/device pages, so analytics tests would have measured "access denied" instead of real queries. The seed now gives each user a plan that fits their link count (> 500 links: pro/business; 51–500: starter/pro; ≤ 50: mostly free). Result: **0 users over their plan's link limit**; plans 421 free / 350 starter / 224 pro / 5 business; links and clicks identical to before (seed time 49 s). Snapshot retaken: **22 s** in total, against **1,093 s** before the dump moved to the Docker volume (same 56 MB dump): about **50× faster**.

**What was done, and why:**
| # | Action | Why |
|---|---|---|
| 1 | [`bench/k6/lib.js`](../../bench/k6/lib.js): loads the code list; picks links with the seed's popularity shape; signs access tokens (same claims as the app's `createAccessToken`, HS256, test-only secret); the Analytics page's 6 request paths | shared by all k6 scripts |
| 2 | [`bench/k6/smoke.js`](../../bench/k6/smoke.js): 1 user, 30 s; each iteration does a redirect, the 6 analytics calls for the hot link, "my links", and creates a link | prove every flow works before measuring |
| 3 | [`bench/run-k6.ps1`](../../bench/run-k6.ps1): optional reset, runs k6, saves `summary.json`, per-request `metrics.csv.gz` and console output to `D:\bench\k6-output\<time>-<script>-<stage>-<label>\` | one command per run, full raw data kept on D: |

**Why tokens are signed instead of logging in:** login sends a one-time code by email after the password, which a load test cannot read. k6 signs the same token the app issues after a successful login, with the benchmark-only secret. Only the emailed-code step is skipped; the login endpoint is tested separately (T6).

**Result: all 70 checks passed, 0 failed requests** (63 requests in 30 s). This is a correctness check with one user, **not a performance measurement**, but it already showed:

| Endpoint (1 user, hot link: 202,046 clicks, owner has 10,066 links) | Avg | Slowest | Response size |
|---|---|---|---|
| `GET /r/:code` (redirect) | 21 ms | 88 ms (first call) | — |
| `GET /api/analytics/:id/overview` | 2,007 ms | **9,906 ms** (first call, nothing cached yet) | 1.1 KB |
| `GET /api/analytics/:id/timeseries` | 293 ms | 507 ms | 2.9 KB |
| `GET /api/analytics/:id/geo` | 318 ms | 520 ms | 1.0 KB |
| `GET /api/analytics/:id/devices` | 292 ms | 314 ms | 0.6 KB |
| `GET /api/analytics/:id/referrers` | 333 ms | 385 ms | 1.7 KB |
| `GET /api/subscription` | 30 ms | 62 ms | 1.2 KB |
| `GET /api/urls/me` ("my links") | 212 ms | 254 ms | **3.6 MB** (all 10,073 links in one response) |
| `POST /api/urls` (create link) | 52 ms | 84 ms | — |

Data received in 30 s: **26 MB**, of which ~25 MB was `/api/urls/me`. Raw output: `D:\bench\k6-output\20261127-182109-smoke-S-smoke\`.

**Found during this step:** F19 (no paging on "my links"), F20 (slow first overview); F4 confirmed (each analytics call ~300 ms for one user on the hot link).

- **Status:** step 4 done.

#### Step 5: seed stage M (2026-11-27, 19:05–20:30)
**Environment at start (19:05):** CPU 1% busy · RAM **4.6 GB free** · C: 18.0 GB free · D: 201.5 GB free · Docker data disk 36.8 GB · Docker VM 1.1 GB in use · VS Code and Edge open · dev containers stopped.

**Runtime layout while seeding:** only bench Postgres and Redis running; backend, worker and Nginx stopped. Postgres temporarily given **4 CPU / 3 GB** and `maintenance_work_mem` 512 MB (`BENCH_DB_*` variables) so the bulk load fits; set back to profile P (2 CPU / 2 GB) before snapshotting.

**What happened:**
| Time | Event |
|---|---|
| 19:06 | Seed started (10,000 users / 1,000,000 links / 10,000,000 clicks) |
| 19:48 | Data **committed** (~43 min). Then `VACUUM ANALYZE` failed: `could not resize shared memory segment ... No space left on device` |
| 19:50 | Checked: all rows and all 4 Click indexes present (6,845 MB), so no re-seed was needed |
| 19:51 | Postgres restarted with `/dev/shm` = 1 GB; clean-up (`VACUUM ANALYZE` 52 s) + summary (24 s) run on their own |
| 19:52 | Code list exported (34 s); Postgres back to 2 CPU / 2 GB; app restarted |
| ~20:25 | Snapshot: **142 s** (template `pburls_seed_m` + 586 MB dump) |
| ~20:30 | Reset tested: **80 s** back to 1,000,000 links / 10,000,000 clicks, Redis empty, backend healthy, worker listening |

**Why it failed (F21):** "No space left" was **not the disk** (D: had ~200 GB free). Docker gives each container a small shared-memory area (`/dev/shm`); it was 256 MB here. `VACUUM` processes the big Click indexes with several parallel helpers that share data through that area, which ran out. Fix: 1 GB for the bench Postgres. Production sets nothing, so it gets Docker's default **64 MB**: large parallel queries there can fail the same way as data grows.

**Why seeding took ~43 min, not the ~10 min estimated:** Postgres showed 100% CPU, i.e. **one** of its 4 CPUs: these large single statements mostly run on one core. The run's timings were not labelled, so the per-step split is not known; step labels (`[step] ...`) were added to `seed.sql` for future runs, plus 64 MB of sort memory for the seeding session (neither changes the data). A faster way to assign plans was **not** applied, because it could change which plan each user gets and stop re-seeds from reproducing the saved snapshots.

**Storage after step 5:** `pburls_bench` 6.8 GB + template `pburls_seed_m` 6.8 GB + template `pburls_seed_s` 0.7 GB + dumps 0.6 GB, all inside Docker's disk on D: (now **55.0 GB**); D: **183.2 GB free**.

**Fix after step 5: worker shown as "unhealthy" (C6).** Docker reported the bench worker as unhealthy (123 failed checks in a row) although it was running and processing jobs. Cause: the bench stack had no worker health check, so the worker used the backend image's default, which asks for the backend's `/ready` page; the worker doesn't serve that page. Production already uses `scripts/healthcheck.mjs --worker` (checks the worker's heartbeat file). The same check was added to `compose.bench.yml` and the worker recreated: **healthy** within 10 s; all 5 bench containers healthy. App code and data unchanged.

- **Status:** step 5 done.

#### Step 6: Grafana for proof screenshots (2026-11-27, 21:00–21:30)
**Why:** the user asked for Grafana screenshots as proof of every measured number (rule 11). Until now monitoring was off in the bench stack and the dev Grafana was stopped, so there was nothing to screenshot.

**What was done (C7):**
1. **lgtm + alloy added to the bench project** ([`compose.bench-obs.yml`](../../compose.bench-obs.yml)), with their own limits (section 2.4). Grafana data lives in the volume `pburls-bench_bench_lgtm_data` (on D:). Config files are copied to `D:\bench\obs` by `sync-src.ps1`, because OneDrive files can't be mounted reliably (F17).
2. **The bench collector has its own config** ([`bench/obs/bench.alloy`](../../bench/obs/bench.alloy)), based on production's:
   - collects every **5 s** (app, containers) and every **10 s** (Postgres, Redis), not 15–30 s, because a run lasts minutes
   - collects **metrics only**
   - adds **per-container CPU and memory together with each container's limit** (cAdvisor), to show how close each container is to its cap
3. **The app is unchanged.** It already produced its metrics (`/metrics`, 527 backend and 545 worker series before the change). Only the service names were set to production's (`pburls-backend`, `pburls-worker`), so the existing PBUrls dashboards work.
4. **k6 sends its results to Grafana** as well as to files. Each run carries its run id (`testid`), which is also written to `run-id.txt` in its output folder. k6's per-URL labels are turned off: with 1M short codes they would create a million series and crash Prometheus.
5. **New dashboard "PBUrls · Bench run"**, generated by [`bench/obs/make-dashboard.mjs`](../../bench/obs/make-dashboard.mjs). It has 4 rows, 27 panels, with a "Test run" picker:
   - k6 requests/s, users, errors, p95/p99/mean latency
   - per container: CPU, CPU % of limit, memory, memory % of limit, disk, network
   - backend latency by route, event-loop lag, click queue, worker jobs/s, Prisma pool busy and wait, query p95
   - Postgres connections, transactions/s, cache hit, disk reads, locks and longest query; Redis commands/s and memory
6. **Every panel's query was checked against live data:** all return series, except "failed requests", which is correctly 0.

**Problems found while setting up:**
- The production collector config lists 4 extra Postgres collectors. In this exporter version, listing collectors **turns the default ones off**, so transactions/s, cache hit and disk-read metrics were missing. In the bench config the defaults are listed explicitly; production is recorded as **F22**.
- k6's latency histogram buckets are coarse (… 100, 250, 500, 750, 1000 ms …). So **Grafana's p95/p99 are estimates; the exact numbers in this report always come from k6's `summary.json`**. The panel descriptions say so.

**Check runs (not measurements):** `smoke` on stage M, twice (`20261127-211526-smoke-M-grafana-check`, `20261127-211912-smoke-M-grafana-check2`). All data reached Grafana. Both times, the first analytics request for the hottest link (1,466,777 clicks) **did not finish within k6's 60 s limit**. `pg_stat_statements` shows that overview query took **62.9 s** (stage S: 9.9 s, F20). Postgres was waiting on disk reads (`IO:DataFilePrefetch`). The second run's query was still running 67 s later, after k6 had given up, so it was cancelled by hand (**F23**). Stage 1 will measure this properly.

**Resource use with monitoring idle:**

| Container | CPU | Memory / limit |
|---|---|---|
| lgtm | 4.5% | 805 MB / 1 GB |
| alloy | 5.7% | 96 MB / 256 MB |
| db | 3.2% | 786 MB / 2 GB |
| backend | 0.4% | 253 MB / 1 GB |
| worker | 5.4% | 234 MB / 768 MB |
| redis | 0.3% | 19 MB / 512 MB |
| nginx | 1.9% | 13 MB / 128 MB |

#### Step 6b: lighter monitoring, saved graphs and marks (2026-11-27 23:30 – 2026-11-28 00:30)
**Why:** the user asked for every run's Grafana graphs to be saved, with the important points marked on the curves, to show in interviews.

**What went wrong first, and what changed:**

| Problem (measured) | Change |
|---|---|
| The bundled `grafana/otel-lgtm` container sat at its 1 GB limit (limit hit 1.39 million times) and froze: Grafana and the API stopped answering. Its own collector used 345 MB, and it also ran Loki, Tempo, Pyroscope and plugins these tests never use | Replaced by plain **Prometheus 3.15** + **Grafana**. Alloy writes to Prometheus directly; k6 sends to Prometheus's OTLP endpoint. Prometheus uses ~105–120 MB |
| **Grafana 13.2** was killed for lack of memory (512 MB, then 640 MB): its process grew from 226 MB to **650 MB after one dashboard load** | **Grafana 11.6**: ~100 MB, flat over 3 loads (100 → 105 → 106 MB); capped at 384 MB |
| Grafana keeps every page's live-update connection open | live updates off (`GF_LIVE_MAX_CONNECTIONS=0`) |
| Prometheus deletes data after 15 days by default | kept for **1 year** (max 20 GB, volume `pburls-bench_bench_prom_data` on D:) |
| Container panels were too short, so their legends hid most containers in screenshots | taller panels (rows 2 and 3) |

**New tools:**
- [`bench/mark.ps1`](../../bench/mark.ps1) puts a **mark on every graph** of a run. There are three kinds:
  - blue: run start and end
  - grey: each load step
  - red: key points, e.g. "capacity reached", "Postgres CPU at its limit"
  Every mark is also saved in the run's `marks.jsonl` on D:, so the marks can be restored if Grafana's data is ever lost.
- [`bench/run-k6.ps1`](../../bench/run-k6.ps1) now writes the run's time window, and marks the run and its load steps automatically (from `bench/k6/<script>.steps.json`).
- [`bench/capture-run.ps1`](../../bench/capture-run.ps1) saves each run's graphs in about **40 s**, into `D:\bench\k6-output\<run id>\grafana\`:
  - one PNG per panel (27), with the marks drawn on them
  - the full dashboard as one image
  - the raw numbers behind every graph (`data/*.json`)
  - the marks themselves
  It restores missing marks first. `-Publish` copies the PNGs into `docs/benchmarks/screenshots/<stage>/<run id>/`; this is done for the median run of each test.
- **Interview charts:** Grafana shows a mark's text only on hover. So for each test, a clean chart is drawn from the same saved data with the key points **labelled on the curve**, e.g. requests/s and p95 as two stacked charts with the capacity point marked. The generator is written in Stage 1 against real ramp data.

**Tested** on check run `20261128-000442-smoke-M-grafana-check3`: 27 panels + full dashboard + data saved in 37 s; marks restored from `marks.jsonl`; Grafana stayed at 115 MB and was not killed. The red mark covers the hot-link analytics request, and the "longest query" curve climbs to ~55 s inside it ([screenshot](screenshots/stage-0/20261128-000442-smoke-M-grafana-check3/26-postgresql-sessions-waiting-on-a-lock-longest-query-s.png)).

- **Status:** **Stage 0 complete.** Next: Stage 1 (baseline, no code changes), with screenshots.

### Stage 1: Baseline (no code changes)
- **Environment at start (2026-11-28 00:36):**

| Item | Value |
|---|---|
| Commit | `0e8e585` (uncommitted changes) |
| CPU | AMD Ryzen 5 5625U, 6 cores / 12 threads, 3% busy |
| RAM | 15.3 GB total, 2.4 GB free at 00:36 → **5.0 GB free** at 00:57 after the user closed Chrome (rule 6) |
| Disk | C: 17.8 GB free · D: 183.1 GB free · Docker data disk 55.0 GB |
| Docker | 8 CPUs, 5.8 GB RAM (WSL VM) |

- **Runtime layout:** everything under test in Docker with profile P limits (section 2.4). Prometheus, Grafana 11.6 and alloy also run in Docker, with their own limits. k6 runs on Windows, outside the limits. Dev containers stopped.
- **Data:** stage M (10k users / 1M links / 10M clicks), reset from the template before every run.
- **Safety rule (user, 2026-11-28):** never push the system far past its limit; stop and analyse instead. [`bench/watchdog.ps1`](../../bench/watchdog.ps1) checks every 5 s and stops k6 if any of these holds twice in a row:
  - failed requests > 1%
  - p95 > 1 s
  - Redis > 80% of maxmemory
  - click queue > 100,000 waiting
  - any app container > 90% of its memory limit

#### T1 Redirect: run 1 (2026-11-28 00:58–01:05, run id `20261128-005810-t1-redirect-M-baseline-r1`)
**Script:** [`bench/k6/t1-redirect.js`](../../bench/k6/t1-redirect.js).
- Open model: k6 starts exactly the target number of requests per second.
- Steps: 50, 100, 200, 400, 600, 800, 1,000, … req/s. Each lasts 60 s: a 10 s climb, then a 50 s hold.
- Links are picked with the seed's popularity shape.
- Every redirect also queues a click for the worker.

**What happened:** the safety watchdog stopped the run at 01:04:56, 32 s into step 7 (1,000 req/s), when p95 reached **2.1 s**. That was a force-stop, because k6's control API was not switched on (fixed for the next runs), so k6 wrote no `summary.json`. The per-step numbers below therefore come from Prometheus (k6's counters are exact; **latency percentiles are estimates** from k6's histogram buckets).

| Step | Target req/s | Completed req/s | p50 ms* | p95 ms* | p99 ms* | Errors % | Pass (p95 ≤ 100 ms, errors < 1%, ≥ 95% completed) |
|---|---|---|---|---|---|---|---|
| 1 | 50 | 49 | 6.9 | 13.0 | 23.5 | 0.00 | yes |
| 2 | 100 | 99 | 6.6 | 13.9 | 38.7 | 0.00 | yes |
| 3 | 200 | 197 | 7.7 | 40.6 | 63.0 | 0.00 | yes |
| 4 | 400 | 394 | 41.6 | **99.5** | 221 | 0.00 | yes (just) |
| 5 | 600 | 590 | 138 | **355** | 588 | 0.00 | **no** |
| 6 | 800 | 776 | 205 | 628 | 921 | 0.00 | **no** |
| 7 (32 s, stopped) | 1,000 | 869 | 493 | 2,208 | 2,442 | 0.00 | **no** |

\* bucket estimates (k6 buckets … 25, 50, 75, 100, 250, 500, 750, 1000, 2500 ms).

**Result (run 1): redirect capacity ≈ 400 req/s** at p95 ≈ 100 ms; it breaks at 600 req/s. There were **no errors at any step**: the app got slower rather than failing.

**Why it breaks (bottleneck: Redis CPU, caused by F1):**

| Evidence (measured right after the stop) | Value |
|---|---|
| Redis CPU with **no traffic** | **~50% of a core = 100% of its 0.5 limit** |
| Redis `KEYS` command (worker cache invalidation, F1) | **23,743 calls, 225 s of Redis time in total**, 9.5 ms each on average, up to 208 ms; everything else (GET, SET, EVALSHA, LPUSH, PUBLISH, …) about 34 s in total |
| Keys in Redis | 244,590 (mostly queued click jobs), so every `KEYS` scan keeps getting longer |
| Click jobs waiting for the worker | **134,035**, draining at **16 clicks/s** (~2.3 h to clear) |
| Worker | only 9.6% CPU, 5 jobs active: it is waiting on Redis, not working |
| Worker stopped → Redis CPU | **50% → 2%** within 5 s |

Redis does one command at a time. Every redirect needs it for the link cache and to queue its click, so redirects wait behind the worker's `KEYS` scans. The more clicks pile up, the bigger Redis gets and the slower each scan becomes: a feedback loop. **Fixing F1 is the first change to make (Stage 2).**

**Monitoring problems in this run (fixed before run 2):**
1. **The Docker VM restarted at 00:53** (all containers restarted), before the reset, because `.wslconfig` was changed to `memory=7680MB` (F25). The collector then got stuck: Prometheus received only 41 writes in 13 minutes, so **container CPU, Redis and worker graphs are missing for this run**. Restarting the collector fixed it; it also got more room (0.5 CPU / 384 MB, was 0.25 / 256 MB). Every run now checks that data is fresh before starting.
2. **k6's control API was off**, so the watchdog could not stop k6 cleanly. k6 now starts with `--address 127.0.0.1:6565`.

**Saved:**
- [interview chart](charts/stage-1/t1-redirect-baseline-r1.png) ([SVG](charts/stage-1/t1-redirect-baseline-r1.svg))
- [Grafana panels and full dashboard](screenshots/stage-1/20261128-005810-t1-redirect-M-baseline-r1/), with 2 red key marks (capacity, break point)
- raw data in `D:\bench\k6-output\20261128-005810-t1-redirect-M-baseline-r1\`

**Status:** run 1 done. Paused for the user to decide the next step (the system could not handle the load, so: stop and think, as agreed).

**Check run after the fixes (not a measurement, 01:16–01:18, `20261128-011649-t1-redirect-M-stoptest`, 20 req/s right after a reset):**
- 656 requests, median **7.8 ms**, but **60 failed** (10 s time-out) and the slowest took **19 s**. They all stalled together around 01:17:30–01:17:50.
- Only one slow database query was logged (520 ms), and Nginx logged 317 client aborts (499).
- So this was the **machine** pausing, not the app slowing down. It happened at 20 req/s, which run 1 handled with p95 13 ms.
- Likely cause: memory pressure after Docker's memory went up to 7.5 GB (F25). Linux reported memory and I/O stalls (`/proc/pressure`: memory full avg300 0.57%, I/O full 3.2%).
- k6 stopped itself through its own 5% failure rule, and `summary.json` was written. The clean stop through k6's API failed to connect at that moment.
- **Docker memory decided (2026-11-28, E2): 6.5 GB.** Measured runs can resume; repeat this check run first to confirm the stall is gone.

**Check run 2 (not a measurement, 12:17:58–12:21:07, `20261128-121758-t1-redirect-M-stoptest2`, 20 req/s right after a reset, Docker at 6.5 GB):**
- Step 1 was normal: p95 **8.9 ms**, 0 errors.
- Then everything stopped for ~70 s: Nginx logged **no requests at all for 40 s** (12:20:10–12:20:50), a 5-second memory sampler on Windows had a 60 s gap, and k6 saw requests up to 46 s. The safety watchdog stopped k6 (p95 3.7 s).
- Windows still had ~3 GB free and the Docker VM ~4.2 of 6.5 GB, so it was **not** memory.
- **Real cause (from the Windows event log, Kernel-Power 506/507): the laptop went into Modern Standby (light sleep).** It was **on battery (29%)**; on battery the screen turns off after 3 minutes without input, then Windows sleeps and pauses Docker.

| Freeze | Windows sleep log |
|---|---|
| check run 1: 01:17:30–01:17:50 | sleep 01:17:31 → wake 01:17:51 |
| check run 2: 12:19:38–12:20:50 | sleep 12:19:38 → wake 12:20:50 |

- **Correction to F25:** the Docker memory change was not the cause of the stalls; sleep was. 6.5 GB is kept anyway (it leaves Windows ~8.8 GB).
- **Run 1 (00:58–01:05) had no sleep inside it**, so its result stands.
- **Rule added (rule 12):** measured runs only with the charger connected, and with screen-off and sleep disabled for the run (battery mode also slows the CPU, which would change the numbers).

- **Results (summary, filled from medians when available):**

| Scenario | Profile | Data | req/s (capacity) | p50 ms | p95 ms | p99 ms | Errors % | Notes |
|---|---|---|---|---|---|---|---|---|
| T1 Redirect | P | M | **≈ 400** (run 1 only; median pending) | 41.6* | 99.5* | 221* | 0.00 | breaks at 600 req/s; bottleneck Redis CPU from worker `KEYS` (F1). *bucket estimates |
| T2 Click ingestion | S | M | pending | | | | | |
| T3 Analytics (hot link) | S | M | pending | | | | | |
| T4 Create link | S | M | pending | | | | | |
| T8 Mixed | S | M | pending | | | | | |

- **Bottleneck observed:** T1: Redis CPU (0.5 limit) taken by the worker's `KEYS` scans (F1); the click queue backs up (134k waiting) and redirects wait on Redis.

### Stage 2: Quick fixes
**Decision (user, 2026-11-28):** fix F1 now and compare against T1 run 1, instead of first completing 3 baseline runs of every test. So the T1 "before" figure is a single run with estimated latencies, and the other tests have no pre-fix baseline.

- **C8 done:** `KEYS` step removed from the worker (it searched for keys nothing creates). Next: rebuild the bench image (`benchsync-src.ps1`, then `up -d --build backend worker`) and run T1 again.

#### T1 Redirect after C8 (2026-11-28 19:09–19:16, run id `20261128-190925-t1-redirect-M-c8-nokeys-r1`)
- **Environment:**
  - Windows RAM 4.7 GB free at the start.
  - Docker VM: 8 CPUs, **6.7 GB** (`.wslconfig` was changed again, to `memory=6656MB`, F25).
  - Same profile P container limits as before.
- **Before this run:**
  - The laptop slept, and Docker restarted on wake, leaving Nginx and monitoring stopped. The first attempt measured only refused connections and is logged as **invalid**.
  - `run-k6.ps1` now has a pre-flight check: all 8 containers running and a real redirect returning 302.
- **Stop:** the watchdog stopped k6 **cleanly** (control API) at p95 2.26 s, 30 s into the 1,000 req/s step. `summary.json` was written, so the latency figures below are **exact** (k6), not estimates.

| Step | Target req/s | Completed req/s | p50 ms | p95 ms | p99 ms | Errors % | Worker CPU | Redis CPU | Backend CPU | DB CPU | Clicks saved/s | Clicks waiting at step end | Pass |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 50 | 50 | 3.9 | 5.4 | 6.9 | 0.00 | 30% | 18% | 10% | 5% | 50 | 0 | yes |
| 2 | 100 | 100 | 3.2 | 4.2 | 5.3 | 0.00 | 53% | 33% | 13% | 8% | 99 | 0 | yes |
| 3 | 200 | 200 | 3.2 | 4.5 | 9.5 | 0.00 | **92%** | 59% | 28% | 19% | 200 | 0 | yes |
| 4 | 400 | 400 | 3.1 | 8.2 | 34.9 | 0.01 | **98%** | 69% | 45% | 22% | 188 | 10,953 | yes |
| 5 | 600 | 600 | 4.3 | **68.9** | 132 | 0.00 | **96%** | 77% | 59% | 22% | 158 | 35,674 | yes |
| 6 | 800 | 796 | 22.6 | **219** | 608 | 0.00 | **92%** | 85% | 65% | 21% | 139 | 73,296 | **no** |
| 7 (30 s, stopped) | 1,000 | n/a | 91.9 | 2,241 | 3,761 | 0.00 | | | | | | | left out |

CPU = % of the container's limit, averaged over the step (cAdvisor via Prometheus).

**Before → after (T1, same profile, same data, same load steps):**

| Metric | Before (run 1, `KEYS` present) | After (C8) | Change |
|---|---|---|---|
| Redirect capacity (p95 ≤ 100 ms, 0 errors) | ≈ 400 req/s | **600 req/s** | **+50%** |
| p95 at 400 req/s | ≈ 99.5 ms* | **8.2 ms** | **~12× faster** |
| p95 at 600 req/s | ≈ 355 ms* (fails) | **68.9 ms** (passes) | ~5× faster |
| p95 at 800 req/s | ≈ 628 ms* | 219 ms | ~3× faster |
| Redis `KEYS` calls | 23,743 (225 s of Redis time) | **0** | removed |

\* before-figures are k6 bucket estimates (run 1's `summary.json` was lost to a forced stop). The before side is a single run; the after side is a single run.

**New bottleneck: the worker (saving clicks).**
- It is at **~95% of its 1-CPU limit from 200 req/s on** and cannot save more than **~200 clicks/s**.
- Beyond that, clicks pile up in Redis: 73k waiting after the 800 req/s step.
- As the queue grows, Redis gets busier, from BullMQ's Lua scripts (`EVALSHA`: 410k calls, 37 s of Redis time). The worker's own rate falls (200 → 139/s), and redirects slow down because they share Redis.
- Next fixes:
  - **F5 (5–8 queries per click → batch them)**: Stage 4, worker batching
  - **F24 (no back-pressure on the queue)**
- Redirects themselves still have headroom: backend 65% of its CPU at 800 req/s.

**Saved:**
- [interview chart](charts/stage-2/t1-redirect-after-c8.png) ([SVG](charts/stage-2/t1-redirect-after-c8.svg))
- [Grafana panels](screenshots/stage-2/20261128-190925-t1-redirect-M-c8-nokeys-r1/), with 3 red key marks: worker at its limit, capacity, break point
- raw data in `D:\bench\k6-output\20261128-190925-t1-redirect-M-c8-nokeys-r1\`

Planned: replace `redis.keys()` in the worker, drop redundant indexes, set connection pool sizes, tune Postgres settings.
- **Results:** pending

### Stage 3: Analytics query optimisation
**When:** 2026-11-29 00:40–01:20, after Stage 4 (C9, C10). The user chose the analytics page as the next priority.

#### T3 baseline: one user, no other load ([`bench/k6/t3-analytics-single.js`](../../bench/k6/t3-analytics-single.js), table by [`bench/analyze-t3.mjs`](../../bench/analyze-t3.mjs))
- **What it does:**
  - Loads the 6 requests of the Analytics page (30-day range) for 3 links, one after another.
  - Runs 2–3 times: the first right after a reset (cold), the rest warm.
  - Request time limit 120 s; the watchdog's p95 limit was raised to 130 s for this one-user test only.
- **Links:** busiest = url 1, ~1.47M clicks, 477k in 30 days, owner on **Starter**, so geo/devices return 403 (plan rule, not measured); medium = url 29, 11.6k clicks, Pro; small = url 2486, 220 clicks, Pro.
- **Environment:** on mains; RAM 3.4–3.8 GB free (single user, light load).

| Busiest link | cold | warm |
|---|---|---|
| overview | **60.0 s → Nginx 504** | 54.5 s |
| timeseries | 60.0 s (504) | 57.6 s |
| referrers | 29.4 s | 29.7 s |
| **whole page** | **149.5 s** | 141.8 s |

Medium link: page 1.3 s (overview 1.2 s). Small link: page 0.15 s.

**Cause (F29), from `EXPLAIN (ANALYZE, BUFFERS)`:**
- Clicks are stored in arrival order, so one link's clicks are scattered over the whole table.
- Example: link 1's first clicks in the window are on pages 405,678, 40,073, 269,324, …, and page 405,678 holds 20 clicks from 15 different links.
- Busiest-link timeseries: 477,773 rows → **479,612 pages, 419,229 from disk (~3.2 GB), 70 s**.
- Medium-link overview: 7,686 rows → 7,724 pages, 0.9 s.

#### C11 covering index
- [`backend/prisma/migrations/20261129010000_click_analytics_covering_index/migration.sql`](../../backend/prisma/migrations/20261129010000_click_analytics_covering_index/migration.sql)
- Replaces `Click_url_id_clicked_at_idx` with the same keys plus `INCLUDE` of every column the analytics endpoints read (visitor_id, is_bot, is_qr_scan, country, city, device_type, browser, operating_system, referer_host, utm_source).
- Applied with the production migration image (18 s on 10M rows), then `VACUUM ANALYZE`; snapshot `pburls_seed_m` re-taken (121 s).
- The snapshot now holds 10,000,001 clicks: the extra one is the T3 pre-flight redirect, counted consistently in the rollups.

| Same query (busiest timeseries) | Before | After C11 |
|---|---|---|
| Plan | Index Scan + one table fetch per row | **Index Only Scan, Heap Fetches: 0** |
| Pages from disk | 419,229 (~3.2 GB) | **6,675 (~52 MB)** |
| Time | 70.0 s | **0.84 s (83×)** |

- **T3 after C11** (`20261129-010901-…-c11-covering-index`): busiest overview 3.2 s, timeseries 0.8 s, but **referrers still 17.5–19.8 s**, and the medium link's referrers got slower (24 → 609 ms).

#### C12 count rows, not ids
- **Cause:** Prisma's `groupBy` (referrers, devices) generates `COUNT("id")`. `id` is not in the index, so every row still needed a table visit.
- **Change:** [`backend/src/services/analytics.service.js`](../../backend/src/services/analytics.service.js): referrers and devices now use one SQL helper with `COUNT(*)`, which gives the same number, since `id` is never NULL.
- The 3 queries of each endpoint now run in parallel (they ran one after another).
- **Output format unchanged.** Checked on the medium link: every breakdown adds up to the link's 3,785 clicks in 30 days.
- Not run: `assistantToolsPostgres` / `workspacePostgres` tests, which need their own test database.
- **Infrastructure fix found on the way:** a recreated backend gets a new address, and Nginx kept the old one, giving 502s. The pre-flight now restarts Nginx once on a 502.

#### T3 after C11 + C12 (`20261129-011355-t3-analytics-single-M-c12-count-star`, 3 loads, all 200 except the plan-blocked 403s)

| Busiest link (1.47M clicks) | Before | After C11 + C12 (cold / warm) | Change (warm) |
|---|---|---|---|
| overview | 60.0 s (504) / 54.5 s | **3.3 s / 3.2 s** | **17×** |
| timeseries | 60.0 s (504) / 57.6 s | **0.85 s / 0.83 s** | **69×** |
| referrers | 29.4 s / 29.7 s | **0.45 s / 0.41 s** | **72×** |
| **whole page** | **149.5 s / 141.8 s** | **4.7 s / 4.5 s** | **31×** |
| Medium link, whole page | 1.3 s | **0.13 s / 0.09 s** | 10–14× |
| Small link, whole page | 0.15 s | 0.13 s / 0.07 s | about the same |

- **Cost:**
  - The index is 1,097 MB (database 6,845 → 7,641 MB, +796 MB).
  - In production it will be bigger: real `visitor_id`s are 64-character hashes, but in the seed data they average 8 characters.
  - Effect on click-saving speed (bigger index to update): **to measure** with T1.
- **Index cost on click saving, measured** (T1, 2026-11-29 07:34, run `20261129-073426-t1-redirect-M-c11-index-cost-r1`; RAM 5.7 GB free after closing background apps; on mains; no standby):

| At 1,000 req/s | C10 run (old index) | With covering index |
|---|---|---|
| Redirect capacity | 1,000 req/s (p95 78.3 ms) | **1,000 req/s** (p95 99.4 ms) |
| Database CPU | 17% | 19% |
| Database disk writes | 29 MB/s | 32 MB/s |
| Worker / Redis / backend CPU | 78% / 79% / 65% | 75% / 80% / 65% |
| Clicks queued | 0 | 0 |

  So the index costs about +2 points of database CPU and +3 MB/s of writes, and capacity is unchanged. The higher p95 at 800 and 1,000 req/s (76 and 99 ms, against 22 and 78 ms) is not explained by any container being busier; it is run-to-run variation (one 3 s request in the 800 req/s step). That is why the final resume numbers need the median of 3 runs.
- **Still open:** the busiest link's overview takes 3.3 s (`COUNT(DISTINCT visitor_id)` and repeat visitors over ~1M rows, with sorts spilling to disk at `work_mem` 16 MB). Geo and devices for a busy link are not measured (plan-blocked for that owner).

**Saved:**
- [before/after chart](charts/stage-3/t3-analytics-busiest-before-after.png)
- [Grafana panels](screenshots/stage-3/20261129-011355-t3-analytics-single-M-c12-count-star/)
- raw data and `t3.json` in each run folder under `D:\bench\k6-output\`

Planned: compare a covering index on `clicks` against per-dimension daily totals.
- **Results:** pending

### Stage 4: Worker batching
**Order changed (user, 2026-11-28: "next fix as per priority"):** after C8 the worker was the bottleneck, so worker batching came before the analytics-query work (Stage 3).

#### Step 1: where the worker's CPU goes (measured, 2026-11-28 19:53–20:00)
- **Method:**
  - Node's CPU profiler (`--cpu-prof`) on the worker during 2 minutes at a steady 200 req/s; profile saved in `D:\bench\profiles\worker-200rps`, analysed with [`bench/analyze-cpuprofile.mjs`](../../bench/analyze-cpuprofile.mjs).
  - Then per-thread CPU from `/proc` over 60 s at 200 req/s.
- **Per-thread result:** the worker used **99.9% of one core, i.e. its whole 1-CPU limit**:

| Thread | CPU (share of one core) |
|---|---|
| **Prisma query engine (Rust, `tokio-runtime-w`)** | **46.6%** |
| JavaScript main thread | 48.6% |
| other | ~5% |

- **Inside the JavaScript thread** (busy time):
  - Prisma's JavaScript side is the largest part (12.9% of profile time).
  - Then socket writes, `ua-parser-js` (3.3%), ioredis (2.8%), GC (2.5%) and BullMQ (1.9%).
- **Conclusion:** about **60% of the worker's CPU went to Prisma**, running 3 separate writes per click (insert the click, upsert hourly, upsert daily).

#### Step 2: C9 batch the click writes
- **Code:**
  - [`backend/worker/clickBatcher.js`](../../backend/worker/clickBatcher.js) (new); [`backend/worker/index.js`](../../backend/worker/index.js) (steps 5–6 hand rows to the batcher).
  - Click-queue concurrency 5 → 100 (`CLICK_WORKER_CONCURRENCY`); batch up to 200 clicks / 20 ms (`CLICK_BATCH_MAX`, `CLICK_BATCH_WAIT_MS`).
- **How:**
  - Each job still does its own parsing, GeoIP and Redis work, then waits for its batch.
  - A batch is **one transaction of 3 statements**: a multi-row `INSERT` of the clicks and one multi-row `INSERT … ON CONFLICT DO UPDATE` each for the hourly and daily rollups (clicks for the same link and hour/day are added together first).
  - One batch is written at a time, so rollup rows are never updated by two transactions at once.
  - A job completes only after its click is committed; a failed batch fails every job in it and BullMQ retries them, as before.
- **Correctness:**
  - Unit test [`backend/test/clickBatcher.test.mjs`](../../backend/test/clickBatcher.test.mjs): 200 random click sequences, with existing rows and split batches. The batched rollups are **identical** to the old one-by-one upserts, including the `top_*` rules (F18 behaviour unchanged).
  - On the real database (1 min at 300 req/s, run `20261128-200322-…-c9-correctness`):
    - 13,197 new click rows; **+13,197** in the hourly and **+13,197** in the daily totals
    - unique (non-bot) visitors 10,999 in the click rows = **+10,999** in the daily rollups
    - 0 failed jobs, 0 errors; queue empty 2 s after the load stopped

#### T1 after C9 (2026-11-28 20:06–20:16, run id `20261128-200635-t1-redirect-M-c9-batching-r1`)

| Step | Target req/s | Completed | p50 ms | p95 ms | p99 ms | Errors % | Worker CPU | Redis CPU | Backend CPU | DB CPU | Clicks saved/s | Pass |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 3 | 200 | 200 | 2.6 | 4.2 | 6.4 | 0.00 | 46% | 56% | 24% | 8% | 199 | yes |
| 4 | 400 | 400 | 3.2 | 24.1 | 86.4 | 0.00 | 76% | **98%** | 43% | 14% | 399 | yes |
| 5 | 600 | 600 | 5.2 | **51.3** | 140 | 0.00 | 62% | **91%** | 55% | 16% | 600 | yes |
| 6 | 800 | 800 | 18.2 | **114** | 185 | 0.01 | 78% | **99%** | 59% | 16% | 788 | **no** (just over) |
| 7 | 1,000 | 998 | 66.4 | 268 | 457 | 0.00 | 77% | **99%** | 64% | 15% | 745 | no |
| 8 | 1,250 | n/a | | | | | | | | | | stall: no request could start |

Exact latencies from k6 `summary.json`; the watchdog stopped the run cleanly at p95 6.7 s, early in step 9.
- **Step 8:** **no requests started at all**, because all 3,000 k6 VUs were waiting on slow responses: the app stalled past 1,000 req/s.
- **Analysis-script fix:** `analyze-steps.mjs` now handles such gaps; it had wrongly treated the complete step 7 as cut short.

**C9 result (vs C8 only):**

| Metric | After C8 | After C8 + C9 | Change |
|---|---|---|---|
| Worker: max clicks saved/s | ~200 (at its CPU limit) | **788** (at 78% CPU) | **~4×** |
| Clicks queued at the end of the 600 req/s step | 35,674 | **0** | backlog gone |
| Clicks queued at the end of the 800 req/s step | 73,296 | 1,162 | −98% |
| Redirect p95 at 600 / 800 / 1,000 req/s | 68.9 / 219 / 2,241 ms | **51.3 / 114 / 268 ms** | 1.3× / 1.9× / 8× lower |
| Database CPU at 600 req/s | 22% | 16% | fewer statements |
| Redirect capacity (p95 ≤ 100 ms) | 600 req/s | 600 req/s (800 misses by 14 ms) | unchanged |

**New bottleneck: Redis CPU** (0.5-CPU limit), at 91–99% from 400 req/s up. Redis's own statistics since the reset:

| Command | Calls | Redis time | Share | What it is |
|---|---|---|---|---|
| EVALSHA | 730,958 | 63.2 s | ~69% | BullMQ Lua scripts: add job, move to active, move to completed, … |
| EVAL | 293,462 | 6.1 s | ~7% | redirect-cache lookup (one per redirect) |
| XADD | 805,490 | 3.6 s | ~4% | BullMQ event stream |
| all others | | ~19 s | ~20% | |

One BullMQ job per click costs several Lua scripts. That bookkeeping, not the click data, now limits redirects (finding **F26**).

**Saved:**
- [interview chart](charts/stage-4/t1-redirect-after-c9.png)
- [Grafana panels](screenshots/stage-4/20261128-200635-t1-redirect-M-c9-batching-r1/), with 4 red marks: Redis at its limit, capacity, 800 req/s, stall
- raw data in `D:\bench\k6-output\20261128-200635-t1-redirect-M-c9-batching-r1\`

Planned: insert clicks in batches; one totals update per link per batch.
- **Results:** pending

#### Step 3: C10 group clicks into one queue job (2026-11-28/29)
**Why:** after C9, Redis (0.5 CPU) was the bottleneck, and ~70% of its time went to BullMQ's per-job Lua scripts, because every click was its own queue job (F26).

**Change:**
- [`backend/src/queues/clickQueue.js`](../../backend/src/queues/clickQueue.js): the backend collects clicks for up to **50 ms**, or 200 clicks, and queues them as **one** `click-batch` job. Settings: `CLICK_ENQUEUE_BATCH_MS`, `CLICK_ENQUEUE_BATCH_MAX`; `0` restores one job per click.
- The redirect never waits for this.
- On shutdown the bag is queued first ([`server.js`](../../backend/server.js)).
- One retry if queueing fails; then the lost count is logged and counted.
- New metrics: `pburls_click_enqueue_total{outcome=buffered|sent|lost}`, `pburls_click_enqueue_batch_size`, and in the worker `pburls_clicks_written_total` (job counts are no longer click counts).
- The worker accepts both the new `click-batch` and the old `click-event` jobs. All clicks of a job run concurrently and join the C9 write batches.

**Trade-off (accepted by the owner, 2026-11-28):**
- If the backend process **crashes**, the clicks collected in the last ≤ 50 ms are lost: at 800 clicks/s about 40 clicks, only their counts; redirects are never affected.
- Before this change the same risk existed for ~1 ms, because queueing was already fire-and-forget.
- A normal stop or deploy loses nothing.

**Correctness check** ([`bench/check-click-count.sh`](../../bench/check-click-count.sh)):
- 2 min at 300 req/s, with a **graceful backend restart** at 60 s.
- k6 received **13,946** redirects (302).
- **13,947** new click rows, and **+13,947** in the daily rollups. The 1 extra is a click the server handled whose response was cut by the restart.
- **0 lost, 0 failed jobs.**

**First T1 attempt invalid** (F27): the laptop was on battery and went into standby during step 2, for 2 h 10 min. Automatic sleep and the screen-off timeout are now disabled for testing; the restore commands are in `D:\bench\power-settings-before.txt`.

#### T1 after C10 (2026-11-29 00:02–00:10, on mains, run id `20261129-000241-t1-redirect-M-c10-enqueue-batch-r1`)

| Step | Target req/s | Completed | p50 ms | p95 ms | p99 ms | Errors % | Redis CPU | Worker CPU | Backend CPU | Nginx CPU | DB CPU | Clicks saved/s | Clicks per queue job | Pass |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 50 | 50 | 3.8 | 5.2 | 6.3 | 0.00 | 9%† | | | | | | | yes |
| 3 | 200 | 200 | 2.6 | 3.7 | 4.8 | 0.00 | 20%† | | | | | | | yes |
| 4 | 400 | 400 | 2.1 | 6.4 | 206‡ | 0.00 | 32%† | | | | | | | yes |
| 5 | 600 | 600 | 2.6 | **12.3** | 70.3 | 0.00 | 56% | 47% | 47% | 34% | 16% | 599 | 31 | yes |
| 6 | 800 | 800 | 2.7 | **22.1** | 81.6 | 0.00 | 66% | 60% | 56% | 44% | 15% | 801 | 41 | yes |
| 7 | 1,000 | 1,000 | 7.4 | **78.3** | 158 | 0.00 | 79% | 78% | 65% | 55% | 17% | 1,001 | 53 | **yes** |
| 8 | 1,250 | n/a | | 2,601 (partial) | | | 30% | 31% | 24% | 20% | 6% | | | stall, watchdog stop |

- † 30-second readings from the live progress line.
- ‡ The laptop's screen-off standby paused everything for 13 s (00:06:37–00:06:50) at the end of step 4. The screen timeout is now disabled.
- Clicks: **216,700 buffered = 216,700 sent, 0 lost.**

**Before → after (T1 redirect capacity, same profile and data):**

| Metric | After C9 | After C10 | Change |
|---|---|---|---|
| Redirect capacity (p95 ≤ 100 ms, 0 errors) | 600 req/s | **1,000 req/s** | **+67%** |
| p95 at 600 / 800 req/s | 51.3 / 114 ms | **12.3 / 22.1 ms** | 4× / 5× lower |
| Redis CPU at 400 / 800 req/s | 98% / 99% | **32% / 66%** | Redis freed |
| Clicks per queue job | 1 | 31–53 | ~40× fewer BullMQ jobs |

**Next limit: not inside the app.**
- At 1,000 req/s no container is at its limit; the highest are Redis at 79% and the worker at 78%.
- At 1,250 req/s **every container's CPU dropped at the same time**, and k6 could not start 2,078 requests because all its VUs were waiting. k6 logged only 11 errors, and Nginx logged nothing.
- So the hold-up is in the path **between Windows and the containers**: Docker Desktop's port forwarding, or k6 itself on Windows. Both run outside the container limits. **To investigate** (F28).

**Saved:**
- [interview chart](charts/stage-4/t1-redirect-after-c10.png)
- [Grafana panels](screenshots/stage-4/20261129-000241-t1-redirect-M-c10-enqueue-batch-r1/), with 3 red marks: standby, capacity, stall
- raw data in `D:\bench\k6-output\20261129-000241-t1-redirect-M-c10-enqueue-batch-r1\`

### Stage 5a: "My links" (T5, finding F19) (2026-11-29 07:45–08:01)
**How it worked:**
- The dashboard downloaded **every** link of the account (`GET /api/urls/me`), with a click count for each, counted from the raw `Click` table.
- It then searched, filtered, sorted and paged in the browser to show 10 rows, and computed the 4 summary numbers there.
- It reloaded every 30 s and on window focus.

**Users** (stage M data; no user has fewer than 13 links):

| User | Links | Why chosen |
|---|---|---|
| bench1 | **46,549** | the most links |
| bench1983 | 106 | owns the busiest link (~1.5M clicks in total) |
| bench1862 | 103 | medium |
| bench9781 | 13 | the fewest |

Distribution: 61 users have > 1,000 links, 1,867 have 101–1,000, 8,072 have ≤ 100.

**T5 baseline, one user** ([`bench/k6/t5-mylinks-single.js`](../../bench/k6/t5-mylinks-single.js), run `20261129-074931-…-baseline-single`):

| User | Response | Time (cold / warm) |
|---|---|---|
| 46,549 links | **16.2 MB** | 972 / 510–621 ms |
| busiest-link owner | 0.04 MB | 68–78 ms (click counts are cheap thanks to the covering index, C11) |
| medium / small | ≤ 0.04 MB | 5–12 ms |

**T5 load: 10 heavy users loading continuously** ([`bench/k6/t5-mylinks-load.js`](../../bench/k6/t5-mylinks-load.js), run `20261129-075125-…-baseline-10heavy`):
- Only **2.6 req/s**, p95 **6.1 s**, **44 MB/s** sent.
- **Backend memory 974 MB of its 1 GB limit**: the watchdog stopped the run at 95%, before the backend could be killed.
- **Backend event-loop lag 1,346 ms**, which also delays every redirect, because the same process serves redirects.
- Backend CPU 83%.

#### C13 server-side paging
- **Backend:**
  - [`url.repository.js`](../../backend/src/repositories/url.repository.js) `listUrlsPageForUser`: one SQL statement returns one page, the total, and the 4 summary numbers. Search, status filter and sort run in the database with the dashboard's exact rules.
  - [`url.service.js`](../../backend/src/services/url.service.js) `listUserUrlsPage`: clamps the inputs; an out-of-range page returns the last page.
  - [`url.controller.js`](../../backend/src/controllers/url.controller.js): `?page=…` returns one page; **without it, the old full list is still returned** for existing clients. That path remains a risk for large accounts.
- **Frontend** ([`DashboardPage.jsx`](../../frontend/src/pages/DashboardPage.jsx)):
  - asks for one page (10 rows) with search, filter and sort
  - search is sent once typing pauses for 250 ms
  - the summary numbers come from the server
  - the subscription request no longer repeats on every list reload
- **Bug fixed on the way (F30):** the MCP tool `list_links` called `listUserUrls(userId, {page, limit, search})`, which expects a user object and ignores paging, so it always returned 0 links. It now uses the paged function.
- **Checks:**
  - frontend: workspace tests 16/16, navigation tests 5/5, eslint clean, production build OK
  - [`bench/check-mylinks.mjs`](../../bench/check-mylinks.mjs): for bench1 and bench1983, every sort × status × (no search / a search) × pages 1, 2 and last, compared with what the old browser code (`visibleLinks`, `linkStatus`) computed from the full list. **72 page checks, 0 mismatches**, and the same summary numbers.
  - The seed data has no expired links, so the "Expired" filter was only checked on an empty result.

**After C13** (runs `20261129-075748-…-c13-paged-single`, `20261129-075932-…-c13-paged-10heavy`; RAM 4.5 GB free, on mains):

| | Before | After C13 |
|---|---|---|
| 46,549-link user, one request | 16.2 MB, 510–972 ms | **~4 KB, 202–435 ms** |
| 10 heavy users: requests/s | 2.6 | **6.7 (2.6×)** |
| 10 heavy users: p95 | 6.1 s | **2.3 s** |
| 10 heavy users: data sent | 44 MB/s | **0.03 MB/s** |
| **Backend memory (peak)** | **974 MB (95% of limit)** | **267 MB** |
| **Backend event-loop lag (p99, max)** | **1,346 ms** | **15 ms** |
| Backend CPU | 83% | **3%** |
| **Database CPU** | 38% | **100%**, the new limit |

**New limit:** every request still counted the clicks of **all** the user's links (46,549 correlated counts) for the "Total clicks" summary number and the "most clicks" sort, while only 10 rows are shown (F31).

#### C14 stored click counter per link (user's choice among: 30 s cache, daily-rollup sums, stored counter)
- **Migration** [`20261129020000_url_clicks_count`](../../backend/prisma/migrations/20261129020000_url_clicks_count/migration.sql):
  - `Url.clicks_count BIGINT NOT NULL DEFAULT 0`, filled once from `Click` (27 s on 10M clicks).
  - Production note: run it with the click worker stopped.
- **Worker** ([`clickBatcher.js`](../../backend/worker/clickBatcher.js)): in the **same transaction** as the click rows, one `UPDATE … FROM (VALUES …)` adds each link's new clicks, bots included, so the counter always equals `COUNT(*)` in `Click`. Links are updated in id order, a fixed lock order.
- **Queries:** "My links", the old full list and the single-link lookups read the stored number; nothing is counted per request any more.
- **All other writers checked:**
  - Account deletion removes the links, so their counters go with them.
  - Link deletion cascades.
  - `src/worker/index.js` also inserts clicks, but **it is not run anywhere** (dead code).
  - Side effect: the assistant's system-metrics article (`dynamicRegistry.js`) already summed a `clicks_count` field that did not exist; it now works.
- **Found on the way, not fixed (F32):** the running worker never sends `click.created` webhooks; only the dead `src/worker/index.js` does.
- **Checks:**
  - unit test `countByUrl` (3/3 batcher tests pass)
  - after the migration: **0 of 1,000,000 links** with a counter different from the real count; snapshot `pburls_seed_m` rebuilt (reset → migrate → `VACUUM ANALYZE` → snapshot), also **0 of 1,000,000** wrong
  - [`bench/check-click-count.sh`](../../bench/check-click-count.sh), 2 min at 300 req/s with a graceful backend restart: 15,147 redirects = 15,147 click rows = +15,147 in the daily rollups, **0 links with a wrong counter**, 0 lost
  - `check-mylinks.mjs`: **72 page checks, 0 mismatches**

**After C14** (runs `20261129-081631-…-c14-counter-single`, `20261129-081828-…-c14-counter-10heavy`; RAM 4.0 GB free, on mains):

| | Before (full list) | C13 (paging) | **C14 (stored counter)** |
|---|---|---|---|
| 46,549-link user, warm | 510–621 ms, 16.2 MB | 202–208 ms | **88–90 ms** |
| 46,549-link user, first load after a reset | 972 ms | 435 ms | **3.3 s** (cold: that user's 46,549 link rows are scattered over the links table and read from disk) |
| Busiest-link owner (106 links) | 68–78 ms | 68 ms | **6 ms** |
| 10 heavy users: requests/s | 2.6 | 6.7 | **15.3 (5.9×)** |
| 10 heavy users: p95 / p99 | 6.1 / 7.1 s | 2.3 / 2.4 s | **0.89 / 3.3 s** |
| Backend memory (peak) | 974 MB | 267 MB | **272 MB** |
| Backend event-loop lag (p99 max) | 1,346 ms | 15 ms | **15 ms** |
| Database CPU | 38% | 100% | 100% |

- **What the test means:** it is a closed loop, with 10 users reloading **without pause**. The dashboard really reloads every 30 s, so 15.3 req/s covers about **450 heavy-account (46k-link) dashboards open at once**.
- **The database still does the most work:** each request reads all 46,549 link rows of the account (summary numbers, filter, sort).
- **If needed later:** store the per-user summary numbers too, and cluster or cover the links table by user (the cold 3.3 s).


### Stage 5b: Create link (T4) (2026-11-29 12:40–13:15)
**Script:** [`bench/k6/t4-create-link.js`](../../bench/k6/t4-create-link.js).
- Same stepped open model as T1: 10, 25, 50, 100, 200, 300, 400, 600 creates/s.
- `POST /api/urls` by a **random Pro/Business user** for each request: 2,528 accounts, exported to `D:\bench\codes\users-unlimited-M.csv`. Those plans have no link limit, so no request is refused by a plan rule.
- Each request creates a link to a unique destination.

**Baseline** (run `20261129-124332-t4-create-link-M-baseline-r1`; RAM 5.7 GB free, on mains):

| Step | creates/s | p50 | p95 | p99 | Errors | Pass |
|---|---|---|---|---|---|---|
| 3 | 50 | 14.3 | 17.6 | 21.7 | 0% | yes |
| 4 | 100 | 15.1 | **23.0** | 76.3 | 0% | yes |
| 5 | 200 | | 2,615 (partial) | | | watchdog stop |

- **Capacity 100 creates/s.**
- At 200/s the CPUs went **down** (backend 38%, DB 12%) while **430 requests waited for one of the backend's 10 raw `pg` pool connections**.
- **Why:** every create holds a pool connection (pool size 10, not configurable, F12) for a whole transaction: `BEGIN`, `SET lock_timeout`, per-user advisory lock, plan-limit check (through **Prisma**, while the `pg` connection sits idle), `INSERT`, `COMMIT`. At most 10 creates can run at once.

#### C15 no lock for plans without a link limit
- [`linkCreationQuota.js`](../../backend/src/services/linkCreationQuota.js): if the user's plan has `max_urls = null` (Pro, Business), there is nothing to enforce, so the create is **one INSERT** on a pooled connection, with no transaction and no lock.
- The plan is read fresh (`cache: false`), as the locked check does. Free (50) and Starter (500) keep the exact lock and check.
- **Check** ([`bench/check-create-limits.mjs`](../../bench/check-create-limits.mjs)):
  - Free user at 50 links → **403**
  - Free user at 45 links, **20 parallel creates → exactly 5 created**, ending at exactly 50
  - Pro user → 201
- **T4 after C15** (`20261129-125116-…-c15-nolock-r1`; RAM 3.4 GB free): capacity **still 100 creates/s**. At 200/s, **0 requests were waiting** for a connection, but the **backend was at 85% CPU**. C15 removed one limit; the next was at about the same rate.

#### Backend CPU profile at 130 creates/s
- Profile `D:\bench\profiles\backend-create-130`; Postgres statistics over 30,867 creates.
- **About 13.7 queries per create**, of which 12 were the same plan lookup repeated:

| Query | Per create |
|---|---|
| Subscription, Plan, PlanLimit (one plan lookup = 3 queries) | **3 × 3 = 9** |
| User (id, email, role), the first part of each plan lookup | ~2.7 |
| User (logged-in user) | 1 |
| **INSERT the link** | **1** |
| foreign-key check | 1 |

- `getActiveSubscription` ran **3 times per create**: in the route middleware `enforceUrlLimit`, in `validateUrlGating` → `hasFeature`, and in the C15 check.
- It writes the plan to Redis but **deliberately never reads it back**: its comment says entitlements come from PostgreSQL, so a failed cache invalidation cannot keep paid access after a refund or downgrade. That rule is kept.

#### C16 read the plan once per request
- [`src/utils/requestScope.js`](../../backend/src/utils/requestScope.js) (new; `AsyncLocalStorage`), registered in [`app.js`](../../backend/src/app.js); [`planLimitService.js`](../../backend/src/services/planLimitService.js).
- Within one HTTP request, the first plan read for a user is reused by later reads in the same request. **Nothing is reused across requests**, so a refund or downgrade still applies on the next request.
- Reads inside a database transaction, and code outside HTTP requests (worker, jobs), are unchanged.
- Helps every route that checks plan features more than once.
- **Checks:**
  - limits check: **PASS** (403 at 50; exactly 5 of 20 parallel; Pro 201)
  - 1,200 creates at 20/s: **6.9 queries per create** (was ~13.7)

**T4 after C15 + C16** (run `20261129-130419-t4-create-link-M-c16-request-memo-r1`; RAM 3.8 GB free; on mains; no standby):

| Step | creates/s | p50 ms | p95 ms | p99 ms | Errors | Backend CPU | DB CPU | Pass |
|---|---|---|---|---|---|---|---|---|
| 3 | 50 | 9.6 | 11.4 | 13.3 | 0% | 22% | 4% | yes |
| 4 | 100 | 8.0 | **10.0** | 13.2 | 0% | 36% | 8% | yes |
| 5 | 200 | 8.8 | **13.5** | 35.7 | 0% | 67% | 15% | yes |
| 6 | 300 | 12.2 | **93.5** | 164 | 0% | 78–91% | 19–25% | **yes** |
| 7 | 400 | | 2,649 (partial) | | | | | watchdog stop |

**Before → after:**

| Metric | Baseline | After C15 + C16 | Change |
|---|---|---|---|
| Create-link capacity (p95 ≤ 100 ms, 0 errors) | 100 /s | **300 /s** | **3×** |
| p95 at 100 creates/s | 23.0 ms | **10.0 ms** | 2.3× lower |
| Database queries per create | ~13.7 | **~6.9** | half |
| Backend CPU at 100 creates/s | 54–66% | **36%** | |

**Next limit:** the backend process's own CPU (91% of 1.5 CPU at 300/s). Prisma is still the largest part of its JavaScript time. A single Node process can only use about one core for JavaScript, so the next step up is **a second backend process** (Stage 5 "role split"), not more CPU for this one.

**Saved:**
- [chart](charts/stage-6/t4-create-after-c16.png)
- [Grafana panels](screenshots/stage-6/20261129-130419-t4-create-link-M-c16-request-memo-r1/)
- profile `D:\bench\profiles\backend-create-130`

### Stage 5c: Mixed real traffic (T8) (2026-11-29 13:24–13:30, after C8–C16)
**Script:** [`bench/k6/t8-mixed.js`](../../bench/k6/t8-mixed.js); table by [`bench/analyze-mixed.mjs`](../../bench/analyze-mixed.mjs).
- Every action runs at once, as a share of a total action rate R:

| Action | Share | What it does |
|---|---|---|
| Redirect | 90% | links picked by popularity |
| "My links" page | 4% | paged, by the owner of a random link |
| Analytics page | 3% | its 6 requests sent in parallel as the browser does, 30 days, random link, by its owner; 403 on plan-blocked pages is not a failure |
| Create link | 3% | random Pro/Business user |

- One open-model scenario per action, all on the same schedule; steps R = 100, 200, 400, 600, 800, 1,000, 1,200.
- **Pass:** redirect p95 ≤ 100 ms, create ≤ 200 ms, "My links" ≤ 500 ms, each analytics request ≤ 1 s; failures < 1%; ≥ 95% completed.
- **Run** `20261129-132440-t8-mixed-M-baseline-r1`: RAM 4.2 GB free, on mains. Watchdog p95 limit set to 3 s (analytics requests are part of the mix); it stopped the run early in the 800 step.

| Step | Actions/s | Redirect p95 | Create p95 | My links p95 | Analytics req p95 | Failures % (r/c/m/a) | Backend CPU | DB | Redis | Worker | Pass |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 100 | 6.4 | 35.9 | 93.7 | 39.9 | 0/0/0/0 | | | | | yes |
| 2 | 200 | 6.2 | 30.2 | 30.5 | 31.4 | 0/0/0/0 | | | | | yes |
| 3 | **400** | **19.6** | **75.5** | **77.4** | **67.1** | 0/0/0/0 | 62% | 29% | 43% | 36% | **yes** |
| 4 | 600 | 1,467 | 1,782 | 1,586 | 1,045 | 0.06/0.11/0/0.02 | **98%** | 46% | 60% | 52% | no |

**Mixed capacity: 400 actions/s**, i.e. 360 redirects/s plus 40 dashboard and create actions/s (16 "My links", 12 analytics pages = 72 requests, 12 creates).

- **Bottleneck:** the single backend process (98% CPU, event-loop lag p99 132 ms at 600), while the database, Redis, worker and Nginx all have headroom.
- Redirects alone reach 1,000/s (T1). Here they fall over at 540/s, because dashboard, analytics and create requests share the **same Node process** and take its CPU.
- **Conclusion:** the next gain is not another query fix but **separating the work**: a second backend process, with redirects and the API/dashboard on different processes (the planned role split, below).

**Saved:** [Grafana panels](screenshots/stage-7/20261129-132440-t8-mixed-M-baseline-r1/), with 2 red marks: capacity and saturation.

### Stage 5: Role split
#### C17 role split on the laptop (2026-11-29 13:30–13:55), result: **no gain here; kept off**
**Set-up** (bench only; production config untouched): [`bench/split.ps1`](../../bench/split.ps1) `-On/-Off`.
- A `redirect` service in [`compose.bench.yml`](../../compose.bench.yml) (Compose profile `split`; same image and code, its own CPU limit).
- [`compose.bench-split.yml`](../../compose.bench-split.yml) mounts the Nginx overrides [`bench/nginx/`](../../bench/nginx/): `/r/` goes to `redirect`; `/api/`, `/socket.io/` and the rest go to `backend`.
- The reset, watchdog, collector (`pburls-redirect`) and chart scripts know the new process.
- **Checks:** redirects served by `pburls-redirect` (its log shows `/r/:shortCode`); 74 `/api/` requests reached `backend` and 0 reached `redirect`; `check-mylinks.mjs` 72 checks, 0 mismatches.
- **Connection budget** with the second process: about 87 of 100, as planned.

| T8 mixed, same data and load | Backend CPU | Mixed capacity | Redirect p95 at 400 | Analytics p95 at 400 | Run |
|---|---|---|---|---|---|
| One backend (before) | 1.5 | **400 actions/s** | 19.6 ms | 67.1 ms | `20261129-132440-…-baseline-r1` |
| Split A | 0.75 + 0.75 | **200** | 73.2 ms | 270 ms (create 277 ✗) | `20261129-133453-…-c17-split-A-r1` (RAM 2.9 GB free) |
| Split B | 1.0 + 1.0 | **400** | 37.6 ms | 99.4 ms | `20261129-134113-…-c17-split-B-r1` (RAM 3.8 GB) |

**What the numbers show:**
- **Split A:** halving the same CPU leaves each Node process less than it can use (about one core of JavaScript), so capacity halves.
- **Split B:** half a CPU more, and the same capacity. At 400 actions/s the two processes used **1.43 cores together**, against **0.93** for the single backend doing the same work. All containers together used 3.06 cores against 2.25.
- **Not fixed overhead:** each process idles at about 1% of a core.
- **Leading explanation (not proven):** the laptop itself. A 15 W, 6-core / 12-thread chip runs each thread slower as more of them are busy (shared cores, lower clock), and k6 and Windows run on the same chip.
- Measuring Windows-side CPU did not give trustworthy numbers: Windows counters showed 9% busy while the containers used 2.09 cores (WSL VM time is not fully visible to them). So the investigation was stopped there instead of quoting unreliable figures (related to F28).

**Decision:** the split stays **off** (one backend, profile P). It stays available (`bench\split.ps1 -On`) and is the first thing to re-test on real servers with dedicated vCPUs (Stage 7), where the laptop's shared cores are not a factor.

**Lesson for the report and interviews:** splitting a process only helps when each part gets enough CPU and the machine has truly free cores. Here, query and design fixes (C8–C16) gave the gains, not more processes.
 (redirect / API / worker)
Planned: `SERVICE_ROLE` setting, Nginx path routing, sockets only on the API role.
- **Results:** pending

### Stage 6: Read replica
Planned: Postgres streaming replica; analytics reads on the replica; read-your-writes on the primary.
- **Results:** pending

### Stage 7: Real AWS calibration
Planned: same k6 script on a temporary t3.small.
- **Results:** pending

### Stage 8: Less backend CPU per request (C18–C22) (code 2026-12-08)
**Why:** T8 (Stage 5c) found the single backend process to be the limit of mixed traffic: 98% CPU and event-loop lag p99 132 ms at 600 actions/s, while Postgres (~0.9 of 2 CPU), Redis and the worker had room. Redirects alone reach 800 req/s; in the mix they failed at 540/s because dashboard work used the same process. The CPU, RAM and disk budget stays fixed (profile P, 5.5 CPU), so the work per request has to shrink, and spare CPU has to move to where it is needed.

**What a redirect did before (read from the code):** metrics → request scope → helmet → CORS → JSON body parser → cookie parser → header middleware → ~20 `/api/...` prefix checks → Redis-backed rate limiter (**Redis round trip 1**) → Redis cache lookup (**round trip 2**) → enqueue (batched since C10) → 302.

**Changes, each measured on its own (one image; each step turns one more on with a `BENCH_*` variable in `compose.bench.yml`):**

| Step | Change | Setting (bench variable) | What it saves |
|---|---|---|---|
| B0 | none: all of the below off (same as the code before Stage 8) | all off | baseline on today's code (the assistant commit changed the backend after Stage 5) |
| C18 | Redirect fast path: `/r/` registered right after the metrics middleware, before all API middleware ([`routes/redirect.route.js`](../../backend/src/routes/redirect.route.js)); the two cookies it needs are read directly | `REDIRECT_FAST_PATH` (`BENCH_REDIRECT_FAST_PATH`) | ~7 middlewares and ~20 route checks per redirect |
| C19 | In-process LRU of hot links (10,000 links, 30 s), filled only from values Redis confirmed; changes publish a "forget" on Redis pub/sub to every process ([`services/redirectMemoryCache.js`](../../backend/src/services/redirectMemoryCache.js)) | `REDIRECT_MEMORY_CACHE_MAX` (`BENCH_REDIRECT_MEMORY_CACHE_MAX`) | Redis round trip 2 for popular links |
| C20 | Redirect rate limit moved to Nginx (`limit_req`, same 100/min per IP with burst 100); the Redis limiter is skipped | `REDIRECT_RATE_LIMIT_AT_EDGE` (`BENCH_REDIRECT_LIMIT_AT_EDGE`), Nginx snippet (`BENCH_NGINX_REDIRECT_LIMIT=on/off`) | Redis round trip 1 |
| C21 | Analytics answers cached in Redis for 30 s, keyed by the link's stored click count, range and plan retention, so a new click always gives a fresh answer ([`services/analyticsCache.js`](../../backend/src/services/analyticsCache.js)) | `ANALYTICS_CACHE_TTL_SECONDS` (`BENCH_ANALYTICS_CACHE_TTL`) | repeated heavy queries + JSON building |
| C22 | Two processes in the backend container (`SERVICE_ROLE=redirect` for `/r/`, the main process for the rest; [`scripts/start-roles.mjs`](../../backend/scripts/start-roles.mjs)), sharing one CPU limit; CPU moved Postgres 2.0 → 1.5, backend 1.5 → 2.0 (total still 5.5) | [`compose.bench-roles.yml`](../../compose.bench-roles.yml) | uses CPU one Node process cannot; redirects no longer wait behind dashboard work |

**Correctness kept (unit tests, 2026-12-08):** `test/redirectMemoryCache.test.mjs` (LRU order, TTL, a forget beats a lookup already in flight, reconnect empties the cache, bounded bookkeeping) and `test/analyticsCache.test.mjs` (key changes with every saved click, range, plan retention; hit returns the stored text; off when TTL 0 or Redis fails): 11/11 pass. Existing redirect, QR, custom-domain, admin, environment, observability, engagement, assistant cache-fence and MCP tests pass. `frontend/test/settings-nginx.sh` now also checks that `/r/` answers 429 after the burst (101 allowed, then 429): passes. Two workspace tests fail the same way on the unchanged code (pre-existing: `browserIdentity.test.mjs` Prisma import, `workspacePostgres` local database).

**Side fixes found while wiring the invalidation:** an admin hard delete did not clear the link's Redis entry (it kept redirecting until `CACHE_TTL_SECONDS`, 6 h); account deletion removed Redis entries without telling other processes. Both now clear Redis and every process's memory.

**Run plan (stage M data, reset before each run, watchdog on):**

| Step | Bench settings | Tests |
|---|---|---|
| B0 | `BENCH_REDIRECT_FAST_PATH=false BENCH_REDIRECT_MEMORY_CACHE_MAX=0 BENCH_REDIRECT_LIMIT_AT_EDGE=false BENCH_NGINX_REDIRECT_LIMIT=off BENCH_ANALYTICS_CACHE_TTL=0` | T1, T8 |
| C18 | B0 + `BENCH_REDIRECT_FAST_PATH=true` | T1, T8 |
| C19 | + `BENCH_REDIRECT_MEMORY_CACHE_MAX=10000` | T1, T8 |
| C20 | + `BENCH_REDIRECT_LIMIT_AT_EDGE=true BENCH_NGINX_REDIRECT_LIMIT=on` | T1, T8 |
| C21 | + `BENCH_ANALYTICS_CACHE_TTL=30` (all on = compose defaults) | T8, T3 |
| C22 | all on + `compose.bench-roles.yml` | T1, T8 |
| final | best set-up, 3 runs each, against B0 × 3 | T1, T8 |

- **Results:** not measured. User decision 2026-12-08: the changes are kept unmeasured for now, and every number in section 9 stays the C8–C16 result. The run plan above and `bench/run-stage8.ps1` are ready if this stage is measured later.

### Stage 9: What each redirect cache layer is worth (2026-12-09 03:00–03:45)
**Question:** a redirect looks a link up in up to three places: the in-process memory cache (C19), then Redis, then PostgreSQL. How much does each layer take off the layer below it, and does it raise capacity?

**Method (ablation, user's option B: one T1 ramp per layer, so single runs, not medians):**
- Same image, data (stage M), limits (profile P) and code for every run: C8–C16, C18 fast path, C20 Nginx limit, C21 analytics cache all on. Only the cache layers change:

| Layer | Redis link cache | Memory cache | Settings |
|---|---|---|---|
| L0 | off | off | `BENCH_REDIRECT_REDIS_CACHE=false BENCH_REDIRECT_MEMORY_CACHE_MAX=0` |
| L1 | on | off | `BENCH_REDIRECT_REDIS_CACHE=true BENCH_REDIRECT_MEMORY_CACHE_MAX=0` |
| L2 | on | 10,000 links, 30 s | `BENCH_REDIRECT_REDIS_CACHE=true BENCH_REDIRECT_MEMORY_CACHE_MAX=10000` |

- New bench-only switch `REDIRECT_REDIS_CACHE=false` makes redirects skip the Redis link cache (default on; production unchanged; unit test in `backend/test/urlService.test.mjs`).
- Each run started from a reset (database from the snapshot, Redis empty, backend restarted, so every cache starts cold and every counter at 0). Run order L0 → L1 → L2, then **L0 again** to check whether the laptop drifted over the 45 minutes.
- Collected per run: steps and capacity (`analyze-steps.mjs`), cache hits/misses per layer (backend `/metrics`), link lookups that reached PostgreSQL (`pg_stat_statements`, `findByShortCode`), CPU per container per step (new [`bench/step-cpu.mjs`](../../bench/step-cpu.mjs): cAdvisor, last 40 s of each 60 s step). Runner: [`bench/run-stage9.ps1`](../../bench/run-stage9.ps1); raw files in `D:\bench\stage9-*`.
- Conditions: on mains, 0 standby events in every run, 3.0–3.8 GB RAM free at the start of each run.

**Where each redirect lookup was answered (whole run):**

| Layer | Lookups | Memory hits | Redis hits | Reached PostgreSQL | Share answered by a cache |
|---|---|---|---|---|---|
| L0 (run 1) | 264,795 | n/a | n/a | 264,795 (100%) | 0% |
| L0 (repeat) | 211,923 | n/a | n/a | 211,923 (100%) | 0% |
| L1 | 294,492 | n/a | 169,268 (57.5%) | 125,224 (42.5%) | **57.5%** |
| L2 | 243,042 | 94,936 (39.1%) | 40,518 (16.7%) | 107,588 (44.3%) | **55.7%** |

- The counters agree with each other: in every run, Redis misses = lookups that reached PostgreSQL exactly.
- The hit rate is about 56–58% (not 90%+) because T1 spreads clicks over a popularity-skewed set of the 1M links and each run starts cold; many links are clicked only once in a run.
- **Redis** takes 57.5% of link lookups off PostgreSQL.
- **The memory cache** answers 39% of lookups without leaving the process, so only 61% of lookups go on to Redis (L1: 100%). It does **not** take more off PostgreSQL (44.3% vs 42.5%): it only keeps links Redis already confirmed, so it moves hits from Redis into memory rather than adding new ones.

**Capacity and p95 per step (single runs):**

| Target req/s | L0 run 1 p95 | L0 repeat p95 | L1 p95 | L2 p95 |
|---|---|---|---|---|
| 400 | 2.7 ms | 3.2 ms | 4.1 ms | 4.5 ms |
| 600 | 4.8 ms | 8.2 ms | 9.6 ms | 9.5 ms |
| 800 | 6.0 ms | 13.7 ms | 39.2 ms | 95.7 ms (one 3.6 s spike) |
| 1,000 | 17.7 ms | 108 ms (fail) | 97.9 ms | 82.1 ms |
| 1,250 | 1,498 ms (fail) | not run | 178 ms (fail) | stopped |
| **Capacity** | **1,000** | **800** | **1,000** | **1,000** |

**CPU cores used per container (average of the step's last 40 s):**

| At 800 req/s | L0 run 1 | L0 repeat | L1 | L2 | Limit |
|---|---|---|---|---|---|
| PostgreSQL | 0.52 | 0.55 | **0.42** | **0.45** | 2.0 |
| Backend | 0.64 | 0.76 | 0.76 | 0.81 | 1.5 |
| Redis | 0.21 | 0.25 | 0.34 | 0.34 | 0.5 |
| Worker | 0.66 | 0.75 | 0.72 | 0.79 | 1.0 |

**What this shows:**
1. **No layer changed capacity on this laptop.** All runs land at 800–1,000 req/s, and the **same L0 settings gave 1,000 and then 800 req/s 35 minutes apart**. Run-to-run noise is as large as any difference between layers, so the p95 differences in the table are **not** attributed to the caches (finding F34).
2. **PostgreSQL is not the redirect bottleneck, even with no cache:** at 800 req/s with every lookup going to the database, it used 0.52–0.55 of its 2 CPUs; at the failing step no container was at its limit. This matches F28: the limit is the laptop's path between k6 and the containers.
3. **What the caches do buy (measured):** Redis takes 57.5% of link lookups off PostgreSQL and lowers its CPU at 800 req/s by about 20% (0.52–0.55 → 0.42–0.45), at the cost of more Redis CPU (+0.1 core). The memory cache keeps 39% of lookups away from Redis. These are the savings that matter once the database or Redis becomes the limit (bigger traffic, a smaller database server, or a network hop to a managed Redis).
4. These are single runs. To quote a capacity per layer, the rule is median of 3 at a **fixed** load (e.g. 800 req/s for 5 min, order rotated), on a machine without the F28 limit.

---

## 8. Change log
Every change made during testing, in order.

| # | Date | Change | Files | Why | Before | After | Kept? |
|---|---|---|---|---|---|---|---|
| C23 | 2026-12-09 | **Bench switch + tools:** `REDIRECT_REDIS_CACHE=false` skips the Redis link cache (default on, production unchanged); per-layer runner and per-step container CPU tool | `backend/src/services/url.service.js`, `backend/src/config/environment.js`, `compose.bench.yml`, `bench/run-stage9.ps1`, `bench/step-cpu.mjs` | Stage 9: measure each cache layer on its own | n/a | Redis takes 57.5% of lookups off PostgreSQL; memory cache answers 39% of lookups; capacity unchanged (laptop-bound, single runs) | yes (switch stays on by default) |
| C22 | 2026-12-08 | **App code + bench config:** `SERVICE_ROLE=redirect` (redirect-only app, no sockets/assistant) and `scripts/start-roles.mjs` (main + redirect process in one container, one shared CPU limit); bench override moves 0.5 CPU from Postgres to the backend | `backend/server.js`, `backend/src/redirectApp.js`, `backend/scripts/start-roles.mjs`, `backend/Dockerfile`, `compose.bench-roles.yml`, `bench/nginx/00-pburls-roles.conf` | T8: one Node process is the limit while Postgres has ~1 CPU spare | pending | pending | pending (production config unchanged until measured) |
| C21 | 2026-12-08 | **App code:** analytics answers (overview, timeseries, geo, devices, referrers) cached 30 s in Redis, key = link + stored click count + range + plan retention; access checked before the cache | `backend/src/services/analyticsCache.js`, `backend/src/controllers/analytics.controller.js` | 6 heavy requests per analytics page, repeated by refreshes, polls and viewers | pending | pending | pending |
| C20 | 2026-12-08 | **Config + app code:** `/r/` rate limit in Nginx (`limit_req`, 100/min per IP, burst 100; main site and custom domains); backend skips its Redis limiter with `REDIRECT_RATE_LIMIT_AT_EDGE=true` (production compose sets it) | `frontend/nginx-limits.conf`, `frontend/nginx-redirect-limit.conf`, `frontend/nginx-routes.conf`, `frontend/Dockerfile`, `infrastructure/scripts/custom-domains.py`, `infrastructure/compose.production.yml`, `backend/src/routes/redirect.route.js` | one Redis round trip per redirect only to count requests | pending | pending | pending |
| C19 | 2026-12-08 | **App code:** in-process LRU of hot redirect lookups (10,000 links, 30 s TTL) with pub/sub invalidation from every link change (edit, deactivate, tracking mode, assistant writes, account deletion, admin delete) | `backend/src/services/redirectMemoryCache.js`, `backend/src/services/url.service.js`, `backend/src/services/cache.service.js`, `backend/src/assistant/tools/cacheFence.js`, `backend/src/services/profile.service.js`, `backend/src/controllers/admin.controller.js`, `backend/server.js` | popular links need a Redis round trip on every click | pending | pending | pending |
| C18 | 2026-12-08 | **App code:** redirect fast path (`/r/` before helmet, CORS, body/cookie parsers, request scope and the API routers) | `backend/src/routes/redirect.route.js`, `backend/src/app.js`, `backend/src/controllers/url.controller.js` | ~7 middlewares and ~20 route checks per redirect that it never uses | pending | pending | pending |
| C17 | 2026-11-29 | **Bench only:** optional role split (`redirect` service for `/r/`, `backend` for the API) with Nginx overrides and `bench/split.ps1`; production unchanged | `compose.bench.yml`, `compose.bench-split.yml`, `bench/nginx/*`, `bench/split.ps1`, `bench/reset.ps1`, `bench/watchdog.ps1`, `bench/obs/bench.alloy`, `bench/chart-steps.mjs`, `bench/sync-src.ps1` | T8: one backend process is the shared bottleneck | mixed capacity 400 actions/s | split A (0.75+0.75): 200; split B (1+1): 400, so no gain on this laptop | **no** (kept off; re-test on real servers) |
| C16 | 2026-11-29 | **App code:** the plan/subscription read is shared within one HTTP request (`AsyncLocalStorage` memo); never across requests, so entitlements stay read from PostgreSQL per request | `backend/src/utils/requestScope.js` (new), `backend/src/app.js`, `backend/src/services/planLimitService.js` | the same plan lookup ran 3× per create (~12 of ~14 queries) | ~13.7 queries per create; capacity 100/s | **~6.9 queries per create; capacity 300 creates/s**; limits still exact | yes |
| C15 | 2026-11-29 | **App code:** creates for plans without a link limit skip the advisory lock and transaction (one INSERT); limited plans unchanged | `backend/src/services/linkCreationQuota.js`, `bench/check-create-limits.mjs` (new) | at 200 creates/s, 430 requests waited for one of 10 pg connections held by lock transactions | 430 waiting at 200/s | 0 waiting (capacity unchanged until C16: backend CPU next) | yes |
| C14 | 2026-11-29 | **Schema + app code:** `Url.clicks_count` stored counter (migration `20261129020000_url_clicks_count`, filled from Click); the worker adds each batch's clicks in the same transaction; all link queries read it | `backend/prisma/…`, `backend/prisma/schema.prisma`, `backend/worker/clickBatcher.js`, `backend/src/repositories/url.repository.js`, `bench/check-click-count.sh` | F31: every "My links" request counted the clicks of all the account's links | 10 heavy users 6.7 req/s, p95 2.3 s | **15.3 req/s, p95 0.89 s**; warm 202 → 88 ms; counters exact (0 of 1,000,000 wrong, also under load) | yes |
| C13 | 2026-11-29 | **App code:** "My links" paged by the server (`GET /api/urls/me?page&pageSize&q&status&sort` → one page + total + summary); dashboard uses it, with a 250 ms search debounce; the old full list is kept without `page`; MCP `list_links` fixed (F30) | `backend/src/repositories/url.repository.js`, `backend/src/services/url.service.js`, `backend/src/controllers/url.controller.js`, `backend/src/mcp/tools/url.tools.js`, `frontend/src/pages/DashboardPage.jsx`, `bench/check-mylinks.mjs` (new) | F19: 16 MB per load; 10 heavy users push the backend to 95% memory and 1.3 s event-loop lag | ~4 KB per load; 10 heavy users: 6.7 req/s (was 2.6), backend 267 MB and 15 ms lag; database CPU now 100% | yes |
| C12 | 2026-11-29 | **App code:** referrers and devices breakdowns use `COUNT(*)` through one SQL helper (was Prisma `groupBy` with `COUNT(id)`); their 3 queries run in parallel | `backend/src/services/analytics.service.js` | `COUNT(id)` prevented index-only scans | busiest referrers 17.5–19.8 s | **0.41–0.45 s**; page 21.7 → 4.5 s | yes |
| C11 | 2026-11-29 | **Schema:** covering index on Click (url_id, clicked_at) INCLUDE the 10 analytics columns, replacing the plain index (migration `20261129010000_click_analytics_covering_index`) | `backend/prisma/migrations/…` | F29: one disk page per click | busiest timeseries 70 s, 3.2 GB from disk | **0.84 s, 52 MB from disk**; index 1,097 MB | yes |
| C10 | 2026-11-28 | **App code:** the backend groups clicks for up to 50 ms / 200 clicks into one `click-batch` queue job (settings `CLICK_ENQUEUE_BATCH_MS`, `CLICK_ENQUEUE_BATCH_MAX`; 0 = old behaviour); flush on shutdown; enqueue metrics; worker accepts both job formats; `pburls_clicks_written_total` | `backend/src/queues/clickQueue.js`, `backend/server.js`, `backend/worker/index.js`, `bench/check-click-count.sh` (new) | F26: ~70% of Redis CPU was BullMQ per-click jobs | capacity 600 req/s; Redis 98% at 400 req/s | **capacity 1,000 req/s**; Redis 32% at 400 req/s; 0 clicks lost (also across a graceful restart) | yes (trade-off accepted: ≤ 50 ms of clicks lost on a crash) |
| E2 | 2026-11-28 | Docker VM memory cap 7.5 GB → **6.5 GB** (`.wslconfig`); WSL restarted; Grafana kept on (run-k6.ps1 uses "Grafana is up" to switch on k6 → Prometheus export, the freshness check and the marks; it uses ~85 MB) | `C:Usersprash.wslconfig` (outside the repo) | F25: at 7.5 GB, Docker's file cache squeezed Windows and the machine stalled for ~20 s | VM 7.5 GB; Windows down to ~2 GB free under load | VM 6.5 GB (6.28 GB usable); Windows 8.7 GB free at idle; all 8 bench containers up, 5 healthy-checked services healthy, monitoring fresh (< 30 s); data intact | yes |
| E1 | 2026-11-28 | Docker VM memory cap 6 GB → 7.5 GB (`.wslconfig`); WSL restarted; WhatsApp and Phone Link closed; old dev and other-project containers stopped again (their restart policy is `always`, so Docker restarted them) | `C:Usersprash.wslconfig` (outside the repo) | containers could use ~5.9 GB of a 6 GB VM under load | VM 6 GB | VM 7.5 GB (7.26 GB usable); all 8 bench containers up, 5 with health checks healthy; data unchanged | yes |
| C9 | 2026-11-28 | **App code:** click writes batched (one transaction of 3 statements per up to 200 clicks); click-queue concurrency 5 → 100 (settings `CLICK_WORKER_CONCURRENCY`, `CLICK_BATCH_MAX`, `CLICK_BATCH_WAIT_MS`) | `backend/worker/clickBatcher.js` (new), `backend/worker/index.js`, `backend/test/clickBatcher.test.mjs` (new) | F5: ~60% of worker CPU was Prisma doing 3 writes per click | worker max ~200 clicks/s at its CPU limit; 35,674 queued after the 600 req/s step | **788 clicks/s** at 78% CPU; 0 queued at 600 req/s; p95 at 800 req/s 219 → 114 ms; totals verified identical | yes |
| C8 | 2026-11-28 | **App code:** removed worker step 9 (`redis.keys("dash_cache:<id>:overview:*")` + `del`) | `backend/worker/index.js` | F1: `KEYS` scanned all of Redis on every click. Nothing in the backend creates `dash_cache` keys (left over from an earlier analytics version, see `git log -S dash_cache`), so it always found nothing: removing it changes no behaviour | T1 run 1: capacity ≈ 400 req/s; `KEYS` = 225 s of Redis time; Redis 100% of its CPU limit | T1: capacity **≈ 400 → 600 req/s (+50%)**; p95 at 400 req/s ≈ 99.5 → 8.2 ms; `KEYS` 23,743 → 0 calls | yes |
| C7 | 2026-11-27/28 | Grafana for the bench stack (final form: Prometheus 3.15 + Grafana 11.6 + alloy, each with own limits; marks; per-run capture of graphs + data), bench collector config (5–10 s, metrics only, per-container CPU/memory vs limit), k6 results sent to Grafana with a run id, "PBUrls · Bench run" dashboard; bench service names set to production's | `compose.bench-obs.yml`, `bench/obs/*`, `bench/run-k6.ps1`, `bench/sync-src.ps1`, `compose.bench.yml` | screenshots as proof (rule 11) | no monitoring of the bench stack | all 27 panels return data; monitoring idle ≈ 0.1 CPU, ~0.4 GB; capture 40 s per run | yes |
| C0 | 2026-11-27 | Added the benchmark stack (config only, no app code changed): resource limits, pool sizes, Postgres/Redis settings, benchmark-only env, data on D: | `compose.bench.yml` | a fixed, production-sized, repeatable test environment | n/a | n/a | yes |
| C6 | 2026-11-27 | Bench worker gets its own health check (`healthcheck.mjs --worker`, same as production) | `compose.bench.yml` | it used the backend's check, which always fails for the worker | worker "unhealthy" (123 failed checks) | worker healthy | yes |
| C5 | 2026-11-27 | Bench Postgres `shm_size` 256 MB → 1 GB; seed script gets step labels and 64 MB session sort memory | `compose.bench.yml`, `bench/seed.sql` | F21; know where seed time goes | `VACUUM` of stage M failed | `VACUUM ANALYZE` 52 s | yes |
| C4 | 2026-11-27 | Snapshot and reset scripts; dumps moved from the `D:\bench\dumps` folder share to the `bench_dumps` Docker volume (still on D:) | `bench/snapshot.ps1`, `bench/reset.ps1`, `compose.bench.yml` | identical starting data for every run; writing dumps through the folder share was very slow (speed-up to be measured on the stage M snapshot) | dump via share: 18 min (S) | reset: 18 s | yes |
| C3 | 2026-11-27 | **App code:** worker reads `LINK_HEALTH_CHECK_ENABLED` (default on, so production is unchanged); when `false`, the 6-hourly and startup link health checks are not scheduled. Bench stack sets it to `false` | `backend/worker/index.js`, `compose.bench.yml` | F15: health check would request every seeded link's destination and load all links into memory | health check ran on every worker start | not scheduled in the bench stack; production unchanged | yes |
| C2 | 2026-11-27 | Benchmark stack made runnable (still no app code changed): build from `D:\bench\src` copy; production migration image; test-only production settings (`JWT_SECRET` in `D:\bench\bench.env`, `BASE_URL`/`CLIENT_URL` on `.test`, email bypass off); Linux Prisma engine target | `compose.bench.yml`, `bench/sync-src.ps1`, `D:\bench\bench.env` | OneDrive blocks Docker builds; production-mode config checks; Windows engine setting leaked from `.env.development` | n/a | stack starts healthy | yes |
| C1 | 2026-11-27 | Default profile changed from S (t3.small) to **P (local max: 5.5 CPU / 4.4 GB / 100 GB)**; S moved to an optional env file | `compose.bench.yml`, `bench/profile-s.env` | production will be bought at the size the laptop can test | n/a | n/a | yes |

---

## 9. Quantifiable results summary
**How to read this table:**
- **"After"** = the **median of 3 runs** on the final code (C8–C16, one backend process, profile P, stage M data: 10k users / 1M links / 10M clicks).
- Each run started from a reset (database restored from the snapshot, Redis emptied) and had the watchdog on.
- Runs 2026-11-29 14:25–15:33 (T1, T4, T8) and 2026-11-30 07:58–08:10 (T5, T3). The laptop was on mains, had 3.5–4.6 GB of RAM free, and logged **0 standby events** in any run (runner: [`bench/repeat-final.ps1`](../../bench/repeat-final.ps1)).
- **"Before"** = a single baseline run on the code before the fixes. It cannot be repeated, because the code has changed.
- Where the final medians are lower than the best single runs reported in sections 7–8 (T1 1,000 → 800, T4 300 → 200), the medians are the numbers to quote. The single runs sat right at the edge: the next step missed p95 100 ms by 5–75 ms.

| Area | Metric | Before | After (median of 3) | Change | Conditions | Fixes |
|---|---|---|---|---|---|---|
| Redirect | max req/s with p95 ≤ 100 ms, 0 errors | ≈ 400 (1 run, latencies estimated) | **800** (800 / 800 / 800) | **2×** | T1 stepped open model, popularity-skewed links | C8, C9, C10 |
| Redirect | p95 at 400 req/s | ≈ 99.5 ms (estimate) | **4.8–8.2 ms** (single runs after C8/C11) | **~12× lower** | T1 step 4 | C8 |
| Click pipeline | clicks saved/s by the worker (1 CPU) | ~200 (at its CPU limit); 134k backlog in 6.5 min | **≥ 1,000** with no backlog (C10 run) | **≥ 5×** | during T1 | C8, C9, C10 |
| Redis | share of Redis time on full-keyspace `KEYS` | 225 s of 259 s (one run) | **0** | removed | T1 | C8 |
| Analytics | whole page, busiest link (1.47M clicks), one user, warm | 141.8 s (overview hit Nginx 60 s → 504) | **3.9 s** (3.8 / 3.9 / 4.0); cold 4.1 s | **36×** | T3 | C11, C12 |
| Analytics | whole page, medium link (11.6k clicks), warm | 1.3 s | **83 ms** (83 / 84 / 76) | **16×** | T3 | C11, C12 |
| Analytics | disk read for one 30-day query on the busiest link | ~3.2 GB (419,229 pages) | ~52 MB (6,675 pages) | **~60× less** | `EXPLAIN (ANALYZE, BUFFERS)` | C11 |
| My links | 10 heavy accounts (46,549 links) loading continuously | 2.6 req/s, p95 6.1 s, backend 974 MB (95% of limit) | **15.7 req/s**, p95 **892 ms** (15.7 / 15.7 / 15.6), backend ~270 MB | **6×** | T5 closed loop | C13, C14 |
| My links | response size, 46,549-link account | 16.2 MB | ~4 KB | **~4,000× smaller** | T5 | C13 |
| Create link | max creates/s with p95 ≤ 100 ms | 100 | **200** (200 / 200 / 200); p95 at 200: **20.4 ms** | **2×** | T4, random Pro/Business users | C15, C16 |
| Create link | database queries per create | ~13.7 | ~6.9 | **half** | `pg_stat_statements` | C16 |
| Mixed traffic | actions/s with every action within target | not measured before the fixes | **400** (200 / 400 / 400) = 360 redirects/s + 40 dashboard/create actions/s | n/a | T8: 90% redirect, 4% my links, 3% analytics page, 3% create | all |
| Correctness | clicks lost / counts wrong | n/a | **0** lost; rollups and stored counters exact on 1,000,000 links, also across a graceful backend restart | n/a | check-click-count, check-mylinks (72 checks), check-create-limits | all |

**Not measured (left out instead of guessed):**
- primary database CPU at a fixed load, before vs after
- Redis cache hit % as a median of 3 (single runs in Stage 9: Redis alone 57.5%, Redis + memory 55.7%, memory 39.1% of lookups)
- click → dashboard live-update latency
- DAU estimate on profile S
- real-AWS calibration (Stage 7)

---

## 10. Findings backlog
Problems found by reading the code, before testing. Each is tested and moved to section 8 when fixed.

| # | Finding | Where | Expected impact | Status |
|---|---|---|---|---|
| F1 | Worker calls `redis.keys("dash_cache:<id>:overview:*")` on every click (and **nothing creates those keys**: dead code from an old analytics version, so every scan finds nothing); `KEYS` scans all of Redis and blocks it | `backend/worker/index.js` (cache invalidation, step 9) | high at load. **Confirmed in T1 run 1:** 23,743 calls used 225 s of Redis time (vs ~34 s for every other command together); Redis at 100% of its CPU limit; redirect capacity ≈ 400 req/s; 134k clicks queued, draining at 16/s | **fixed in C8** (2026-11-28): redirect capacity ≈ 400 → 600 req/s |
| F2 | `Url.short_code` has two identical indexes (`@unique` and `@@index`) | `backend/prisma/schema.prisma` | slower link inserts, extra disk | open |
| F3 | `Click.url_id` has its own index although `(url_id, clicked_at)` already covers it | `backend/prisma/schema.prisma` | slower click inserts, extra disk | open |
| F4 | Analytics `GROUP BY` (devices, browsers, platforms, referrers, geo, UTM, repeat visitors) runs on raw clicks | `backend/src/services/analytics.service.js` | slow for links with many clicks | partly: raw clicks are now read from the covering index (C11, C12); pre-aggregated summaries (option B) only if needed at larger scale |
| F5 | Each click = ~5–8 separate queries in the worker | `backend/worker/index.js` | limits worker clicks/s. **Measured:** ~60% of worker CPU in Prisma (3 writes per click); max ~200 clicks/s | **fixed in C9**: 788 clicks/s |
| F6 | Prisma pool size not set (default threads × 2 + 1 per process) | `backend/src/config/prismaClient.js` / env | can exhaust `max_connections` with several processes | open |
| F7 | Postgres on default memory settings (`shared_buffers` 128 MB) | `docker-compose.yml` | slower queries once data exceeds cache | open |
| F8 | Redis has no `maxmemory` | `docker-compose.yml` | cache can grow without limit | open |
| F9 | With 2+ socket servers, each tab gets one bell per server (worker publishes to `ws:url:*`, then every server re-broadcasts through the Redis adapter) | `backend/src/config/socket.js`, `backend/worker/index.js` | only matters once there are 2+ socket servers | open (not active: 1 socket server) |
| F10 | Old unused socket module without auth | `backend/src/analytics/socket.js` | none today; risk if wired up | open |
| F11 | `analytics.service.js` creates its **own** `PrismaClient` instead of reusing the shared one, so the backend has two Prisma pools (double the connections and memory) | `backend/src/services/analytics.service.js:5` | more DB connections per process; limits how many backend copies fit under `max_connections` | open |
| F12 | (T4: the raw `pg` pool of 10 capped creates at ~100/s while connections were held by lock transactions; relieved by C15.) The backend uses **two different database libraries** (Prisma and a raw `pg` pool with default size 10 and no setting to change it) | `backend/src/config/db.js` | pool sizing must be managed in two places | open |
| F13 | Production compose sets **no CPU/RAM limits** and **no pool sizes** for backend and worker on a 2 GB t3.small | `infrastructure/compose.production.yml` | one process can starve the others; connection count unbounded | open |
| F15 | **Link health check does not scale.** `processHealthCheck` loads **all** active links into memory at once (`findMany` with no paging), then requests every destination URL, 5 at a time with a 5 s timeout, on **every worker start** and every 6 hours. No setting turns it off. At 1M links: ~1M outbound requests per pass; slow sites could make one pass take days; the link list alone could exceed the worker's memory | `backend/worker/index.js` (`processHealthCheck`, schedule near line 660) | high: memory, outbound traffic, and CPU noise in every benchmark | partly: can now be turned off (C3); the scaling problem itself is still open |
| F19 | **Fixed by C13 (server paging)**; the old full list is still available without `page`. **"My links" had no paging:** `GET /api/urls/me` returns every link of the user in one response, with a click count for each. A user with 10,073 links gets a **3.6 MB** response; size and work grow without limit as users add links | `backend/src/routes/url.routes.js` (`/me` → `fetchUserUrls`) | high for power users: memory, bandwidth, slow dashboard | open |
| F20 | **Fixed by C11 (overview 60 s → 3.3 s for 1.47M clicks)**. First (uncached) analytics overview for a link with 202,046 clicks took **9.9 s** with a single user (stage S). On stage M (1,466,777 clicks) it took **62.9 s** (check run, `pg_stat_statements`), so k6's 60 s limit gave up first | `backend/src/services/analytics.service.js` (overview) | first visit to a busy link's page is very slow; at stage M it effectively fails | open |
| F22 | The production collector config lists 4 extra Postgres collectors (`enabled_collectors`). In this exporter version that **turns off the default collectors**, so `pg_stat_database_*` (transactions/s, cache hit, disk reads, deadlocks) is never collected and those dashboard panels stay empty | `infrastructure/observability/config.alloy` | production dashboards miss key database panels | open (bench config lists the defaults) |
| F24 | **No back-pressure on the click queue:** when the worker falls behind, clicks keep piling up in Redis (134,035 in 6.5 min in T1 run 1). Redis has `noeviction` with 384 MB, so a long overload would fill it, and then **redirects would fail**, because queuing the click is part of the redirect | `backend/src/queues/clickQueue.js`, redirect route | an overload of the worker can take redirects down | open |
| F25 | **Docker VM restarted** at 00:53 on 2026-11-28: `C:Usersprash.wslconfig` was changed from `memory=6GB` to `memory=7680MB` (not by the benchmark scripts), and WSL restarts to apply it (Windows event log: VM network recreated 00:53:01). All containers restarted; the collector then stalled until restarted. Docker now sees **7.4 GB** (was 5.8 GB) while Windows had ~4 GB free | laptop / `.wslconfig` | environment changed mid-stage; less RAM left for Windows; monitoring can go silently missing | **cause corrected 2026-11-28: Modern Standby (laptop on battery), not memory**; open: user to confirm the memory size. Mitigated: data freshness is checked before each run |
| F26 | **One BullMQ job per click:** each click costs several Redis Lua scripts (add, move to active, move to completed, events). After C9 this is ~70% of Redis's CPU, and Redis (0.5 CPU) is the bottleneck from 400 req/s | `backend/src/queues/clickQueue.js`, `backend/src/controllers/url.controller.js` | limits redirects, because every redirect also uses Redis | **fixed in C10**: Redis 98% → 32% at 400 req/s; capacity 600 → 1,000 req/s |
| F27 | **Laptop sleeps during tests:** it ran on battery and Windows enters Modern Standby after 3 min without input (5 min on mains). T1 for C10 froze at step 2 for 2 h 10 min (21:47:40 → 23:57:22) and is invalid; standby also hit the C10 correctness check (21:33–21:44: counts still valid, only paused) | Windows power settings | invalid runs | fixed for testing: automatic sleep off (`powercfg /change standby-timeout-ac 0`, `-dc 0`). Restore after testing: `standby-timeout-ac 5`, `-dc 3` (saved in `D:enchpower-settings-before.txt`) |
| F28 | At 1,250 req/s the whole path stalls while every container still has CPU to spare (all drop together; k6 VUs all waiting, 2,078 requests not started). The hold-up is outside the app containers: Docker Desktop's Windows-to-Linux port forwarding or k6 on Windows (both outside the limits) | laptop test set-up | caps what this laptop can measure, not necessarily the app | open: to investigate |
| F29 | **Analytics read ~one disk page per click:** clicks are stored in arrival order, so a link's clicks are scattered across the whole 3.9 GB `Click` table. The `(url_id, clicked_at)` index finds them, but every row is then fetched from a different 8 KB page. Busiest link, 30-day timeseries: 477,773 rows → 479,612 pages (419,229 = ~3.2 GB from disk), **70 s**; plus a sort spilling to disk (`work_mem` 16 MB). Medium link overview: 7,686 rows → 7,724 pages, 0.9–1.2 s. Every analytics endpoint queries raw clicks (F4) | `backend/src/services/analytics.service.js`, `Click` table layout | analytics page for a busy link takes 2.5 min; the overview hits Nginx's 60 s limit (504) | **fixed in C11 + C12**: busiest-link analytics page 141.8 s → 4.5 s (warm); overview 3.3 s still open |
| F34 | **Large run-to-run variation on the laptop:** the same T1 settings (Stage 9 L0) gave capacity 1,000 and then 800 req/s 35 minutes apart (p95 at 1,000 req/s: 17.7 → 108 ms), with mains power, no standby and enough RAM | laptop test set-up (heat, background load, WSL memory; related to F28) | single runs cannot tell apart changes smaller than ~25%; quote medians of 3 with order rotated | open |
| F30 | MCP tool `list_links` passed a user id where a user object was expected and its paging arguments were ignored, so it always returned 0 links | `backend/src/mcp/tools/url.tools.js` | AI/MCP clients could never list links | **fixed in C13** |
| F31 | "My links" still counts the clicks of **every** link of the account on each request (for the "Total clicks" number and the "most clicks" sort). For 46,549 links, 10 users at once hold the database at 100% CPU (p95 2.3 s) | `backend/src/repositories/url.repository.js` | heavy accounts load the database | **fixed in C14** (stored counter): 10 heavy users 6.7 → 15.3 req/s |
| F32 | The running worker (`worker/index.js`) never sends `click.created` webhooks; only the unused `src/worker/index.js` does. Customers who register a webhook receive nothing | `backend/worker/index.js`, `backend/src/worker/index.js` | product bug (not performance) | open: outside this work |
| F33 | Plan/subscription lookups: the same user's plan was read from PostgreSQL 3 times per create (4 queries each); a Redis copy is written but deliberately never read | `backend/src/services/planLimitService.js` and its callers | ~12 extra queries per create; same on other feature-gated routes | **fixed in C16** (one read per request) |
| F23 | **No query time limit:** when a client gives up (k6 after 60 s; a browser or Nginx would too), Postgres keeps running the analytics query. A second one was still running 67 s later. No `statement_timeout` is set for the app's database users, and the request is not cancelled when the client disconnects | Prisma / `pg` settings, `backend/src/services/analytics.service.js` | under load, abandoned slow queries pile up and use CPU, disk and connections | open |
| F21 | Postgres containers have a tiny shared-memory area (`/dev/shm`): production sets none, so Docker's **64 MB** default applies. Parallel work on big tables (`VACUUM` of the 10M-row Click table here; also large parallel analytics queries) fails with "could not resize shared memory segment ... No space left on device" | `infrastructure/compose.production.yml` (db), `docker-compose.yml` (db) | can break maintenance and big queries as data grows | open (bench stack fixed: `shm_size: 1g`) |
| F18 | Rollup columns `top_country`, `top_referrer`, `top_device` store the **latest** click's value, not the most frequent, so the "top" shown is whichever value came last | `backend/worker/index.js` (rollup upserts, step 6) | correctness of the summary fields | open |
| F16 | `.env.development` sets `PRISMA_CLI_BINARY_TARGETS` for Windows; any container that loads that file (the dev `docker-compose.yml` backend too) tries to download Windows Prisma engines and fails | `.env.development`, `docker-compose.yml` | dev compose migrations break | open (worked around in the bench stack) |
| F17 | Project lives inside OneDrive: 55 files were "online-only", and Docker cannot build from OneDrive-managed files at all | project location | every Docker build from the repo folder fails; sync noise on `node_modules` | open (worked around: build from `D:\bench\src`) |
| F14 | Dev Redis has **no `maxmemory`** and uses the default eviction policy; BullMQ needs `noeviction` (production already has it) | `docker-compose.yml` | dev only; queue jobs could be evicted under memory pressure | open |

---

## 11. Resume bullets (measured only)
Google's XYZ form (accomplished X, as measured by Y, by doing Z). Every number is a median of 3 runs from section 9, or a single measured run where marked. All on a laptop with fixed Docker limits (backend 1.5 CPU, worker 1, Postgres 2, Redis 0.5), with 1M links / 10M clicks.

- **Doubled redirect throughput** of a Node.js/Express URL shortener from ~400 to 800 req/s at p95 < 100 ms with 0 errors (k6 load tests, median of 3, 1M links / 10M clicks) by removing a full-keyspace Redis `KEYS` scan from the click worker, batching click writes into one transaction per 200 clicks, and grouping clicks into one BullMQ job per 50 ms.
- **Cut analytics page load for a 1.5M-click link from 142 s to 3.9 s (36×)** and removed 60 s gateway time-outs, by diagnosing scattered heap reads with `EXPLAIN (ANALYZE, BUFFERS)` (3.2 GB → 52 MB read per query) and adding a PostgreSQL covering index for index-only scans.
- **Raised click-processing capacity ≥ 5× (~200 → ≥ 1,000 clicks/s with no backlog)** on a 1-CPU worker, by profiling it (`--cpu-prof`, per-thread CPU) to find 60% of its time in ORM round trips, then batching rows into multi-row upserts while keeping rollups exact (verified on 1M links).
- **Made the "My links" dashboard 6× more scalable** (2.6 → 15.7 req/s for 46k-link accounts, response 16 MB → 4 KB, backend memory 974 → 270 MB) with server-side pagination and a transactionally maintained per-link click counter.
- **Doubled link-creation throughput (100 → 200/s, p95 20 ms)** by removing an unnecessary per-user advisory-lock transaction for unlimited plans and sharing plan lookups within a request (13.7 → 6.9 queries per create), while keeping plan limits exact under 20 concurrent requests.
- **Built a repeatable performance lab:**
  - Docker resource profiles with snapshot/reset of 10M-row data
  - k6 open-model step tests with a safety watchdog
  - Prometheus/Grafana dashboards with per-run annotations
  - automated before/after charts and correctness checks
  - a findings log of 33 issues (incl. 2 production bugs: MCP link listing always empty, webhooks never sent)

---

## 12. Appendix: commands
Filled in when the benchmark scripts are added (Stage 0).

| Task | Command |
|---|---|
| Copy source to D: (before every build) | `powershell -ExecutionPolicy Bypass -File bench\sync-src.ps1` |
| Build + start benchmark mode (profile P) | `docker compose -f compose.bench.yml --env-file .env.development up -d --build` |
| Start with profile S instead | add `--env-file bench/profile-s.env` to the command above |
| Stop benchmark mode | `docker compose -f compose.bench.yml --env-file .env.development stop` |
| Seed stage S / M | `powershell -ExecutionPolicy Bypass -File bench\seed.ps1 -Stage S` (or `-Stage M`) |
| Snapshot (after seeding) | `powershell -ExecutionPolicy Bypass -File bench\snapshot.ps1 -Stage S` |
| Reset before a run | `powershell -ExecutionPolicy Bypass -File bench\reset.ps1 -Stage S` |
| Run a k6 scenario (with reset) | `powershell -ExecutionPolicy Bypass -File bench\run-k6.ps1 -Script smoke -Stage S -Label smoke -Reset` |
| Record the environment | `powershell -ExecutionPolicy Bypass -File docs\benchmarks\env-snapshot.ps1 -Label "<stage>"` |
| Give Docker VM cache back to Windows | `wsl -d docker-desktop -u root -e sh -c "sync; echo 3 > /proc/sys/vm/drop_caches"` |
| Restart the dev containers afterwards | `docker start pburls_db pburls_redis` |
| Append a result to results.csv | one line per run, by hand from k6's `summary.json`; quote the `notes` field |
| Start Grafana for the bench stack (C7) | `docker compose -f compose.bench.yml -f compose.bench-obs.yml --env-file .env.development up -d prometheus grafana alloy` |
| Stop Grafana for the bench stack | `docker compose -f compose.bench.yml -f compose.bench-obs.yml --env-file .env.development stop prometheus grafana alloy` |
| Open the run dashboard | http://127.0.0.1:3002/d/pburls-bench (pick the run in "Test run"; its id is in the run's `run-id.txt`) |
| Rebuild the run dashboard after editing it | `node bench/obs/make-dashboard.mjs`, then `bench\sync-src.ps1` (Grafana reloads within 30 s) |

### Screenshot procedure (rule 11)
1. Before a run, the user is told the run id and the dashboard link.
2. After the run, `bench\capture-run.ps1 -RunId <id>` saves every panel, the full dashboard and the data automatically. Key points are marked with `bench\mark.ps1` before capturing. For a manual screenshot: set the time range to 1 minute before the start through 1 minute after the end, select the run in **Test run**, and set refresh to Off.
3. Screenshots are taken for the **median run** of each test only (the one used in the results; user decision 2026-11-27). Take one screenshot per row of "PBUrls · Bench run" (rows 1–4). For database-heavy runs, also take "PBUrls · Bottleneck triage". The other two runs stay in Grafana (kept for 1 year, up to 20 GB, in the volume on D:) and as k6 files, so they can be screenshotted later.
4. Save them as `docs/benchmarks/screenshots/<stage>/<run-id>-<row>.png`, e.g. `stage-1/20261127-2200-t1-redirect-M-ramp-r1-k6.png`.
5. The run's stage-log entry links its screenshots.
