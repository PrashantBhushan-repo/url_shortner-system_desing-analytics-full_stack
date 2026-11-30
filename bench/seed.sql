-- Benchmark seed: fills User, Subscription, Url, Click, UrlStatsHourly, UrlStatsDaily
-- with realistic, skewed random data. Run by bench/seed.ps1 against the benchmark DB only.
--
-- psql variables (set by seed.ps1):
--   users, links, clicks   row counts
--   days                   clicks are spread over the last N days
--   seed                   random seed, so the same stage always produces the same data
--   pw_hash                bcrypt hash of the test-only password for every seeded user
--
-- Shape (see PERFORMANCE_REPORT.md section 4.3):
--   link popularity  power law: rank^7.2  -> top 20% of links get ~80% of clicks, top 1% ~50%
--   link owners      power law: a few power users own many links, most own a handful
--   time             last N days, ~75% in daytime hours, 3 spike days carry 5% extra
--   country, device, browser, referrer, bots (~7%), unique (~60%) weighted like real traffic

\set ON_ERROR_STOP on
\timing on

SET client_min_messages = warning;
SELECT setseed(:seed / 1000.0) \gset
SET synchronous_commit = off;
SET maintenance_work_mem = '256MB';
SET work_mem = '64MB';  -- seeding session only: big GROUP BY sorts stay in memory (does not change the data)

-- Refuse to run anywhere except the benchmark database.
DO $$ BEGIN
  IF current_database() <> 'pburls_bench' THEN RAISE EXCEPTION 'seed.sql only runs on pburls_bench, not %', current_database(); END IF;
END $$;

-- Everything below runs in ONE transaction: if the run is interrupted, Postgres rolls it all back
-- (including the dropped Click indexes), so the schema is never left half-changed.
BEGIN;

-- Start from empty seeded tables (plans and the schema stay).
TRUNCATE "Click", "UrlStatsHourly", "UrlStatsDaily", "Url", "Subscription", "RefreshToken", "LoginEvent", "User" RESTART IDENTITY CASCADE;

-- ---------- Lookup tables for weighted choices (temporary, dropped at the end) ----------
CREATE TEMP TABLE w_geo (lo float8, hi float8, country text, state text, city text, lat float8, lon float8, tz text, lang text);
INSERT INTO w_geo VALUES
  (0.00,0.14,'India','Maharashtra','Mumbai',19.08,72.88,'Asia/Kolkata','en-IN'),
  (0.14,0.24,'India','Karnataka','Bengaluru',12.97,77.59,'Asia/Kolkata','en-IN'),
  (0.24,0.33,'India','Delhi','New Delhi',28.61,77.21,'Asia/Kolkata','hi-IN'),
  (0.33,0.40,'India','Telangana','Hyderabad',17.39,78.49,'Asia/Kolkata','en-IN'),
  (0.40,0.52,'United States','California','San Francisco',37.77,-122.42,'America/Los_Angeles','en-US'),
  (0.52,0.60,'United States','New York','New York',40.71,-74.01,'America/New_York','en-US'),
  (0.60,0.68,'United Kingdom','England','London',51.51,-0.13,'Europe/London','en-GB'),
  (0.68,0.74,'Germany','Berlin','Berlin',52.52,13.41,'Europe/Berlin','de-DE'),
  (0.74,0.80,'Brazil','Sao Paulo','Sao Paulo',-23.55,-46.63,'America/Sao_Paulo','pt-BR'),
  (0.80,0.85,'Canada','Ontario','Toronto',43.65,-79.38,'America/Toronto','en-CA'),
  (0.85,0.89,'Singapore','Singapore','Singapore',1.35,103.82,'Asia/Singapore','en-SG'),
  (0.89,0.93,'Australia','New South Wales','Sydney',-33.87,151.21,'Australia/Sydney','en-AU'),
  (0.93,0.96,'United Arab Emirates','Dubai','Dubai',25.20,55.27,'Asia/Dubai','ar-AE'),
  (0.96,0.98,'Japan','Tokyo','Tokyo',35.68,139.69,'Asia/Tokyo','ja-JP'),
  (0.98,1.01,'Unknown','Unknown','Unknown',NULL,NULL,'Unknown','en');

CREATE TEMP TABLE w_ua (lo float8, hi float8, device_type text, device_name text, browser text, browser_version text, os text, os_version text, screen text, ua text);
INSERT INTO w_ua VALUES
  (0.00,0.38,'mobile','Galaxy S23','Chrome','124.0','Android','14','412x915','Mozilla/5.0 (Linux; Android 14; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36'),
  (0.38,0.58,'mobile','iPhone','Mobile Safari','17.4','iOS','17.4','390x844','Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'),
  (0.58,0.61,'mobile','Redmi Note 13','Samsung Internet','24.0','Android','13','393x873','Mozilla/5.0 (Linux; Android 13; 23129RAA4G) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/24.0 Chrome/117.0 Mobile Safari/537.36'),
  (0.61,0.83,'desktop','Unknown','Chrome','124.0','Windows','10','1920x1080','Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'),
  (0.83,0.89,'desktop','Unknown','Edge','124.0','Windows','10','1536x864','Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 Edg/124.0'),
  (0.89,0.93,'desktop','Macintosh','Safari','17.4','Mac OS','14.4','1440x900','Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15'),
  (0.93,0.95,'desktop','Unknown','Firefox','125.0','Linux','Unknown','1920x1080','Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0'),
  (0.95,1.01,'tablet','iPad','Mobile Safari','17.4','iOS','17.4','820x1180','Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1');

CREATE TEMP TABLE w_ref (lo float8, hi float8, referrer text, host text, utm_source text, utm_medium text);
INSERT INTO w_ref VALUES
  (0.00,0.40,'Direct','Direct',NULL,NULL),
  (0.40,0.55,'https://www.google.com/','Google Search','google','organic'),
  (0.55,0.67,'https://www.instagram.com/','Instagram','instagram','social'),
  (0.67,0.75,'https://t.co/','Twitter/X','twitter','social'),
  (0.75,0.82,'https://www.linkedin.com/','LinkedIn','linkedin','social'),
  (0.82,0.88,'https://www.facebook.com/','Facebook','facebook','social'),
  (0.88,0.92,'https://www.youtube.com/','YouTube','youtube','video'),
  (0.92,0.95,'https://www.reddit.com/','Reddit','reddit','social'),
  (0.95,1.01,'https://news.example.org/','news.example.org','newsletter','email');

\echo [step] users
-- ---------- Users (+ subscriptions) ----------
INSERT INTO "User"(id, name, email, "passwordHash", role, status, "emailVerified", "createdAt")
SELECT md5('bench-user-' || g)::uuid::text,
       'Bench User ' || g,
       'bench' || g || '@bench.pburls.test',
       :'pw_hash', 'USER', 'ACTIVE', true,
       now() - (365 * random()) * interval '1 day'
FROM generate_series(1, :users) g;

\echo [step] links
-- ---------- Links ----------
-- Short codes: 7-character Base62 from (id * odd multiplier) mod 62^7, a one-to-one mix, so codes are unique and not sequential.
CREATE OR REPLACE FUNCTION pg_temp.b62(n bigint) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE a constant text := '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'; s text := ''; i int;
BEGIN FOR i IN 1..7 LOOP s := substr(a, (n % 62)::int + 1, 1) || s; n := n / 62; END LOOP; RETURN s; END $$;

INSERT INTO "Url"(id, short_code, long_url, user_id, custom_alias, is_active, created_at, is_alive, health_check_failures, engagement_enabled, tracking_disabled)
SELECT g,
       pg_temp.b62((g * 2654435761::bigint) % 3521614606208),
       'https://dest.bench.pburls.test/p/' || g || '?ref=bench',
       md5('bench-user-' || (1 + floor(:users * power(random(), 3)))::int)::uuid::text,
       false, true,
       now() - ((:days + 30) + 300 * random()) * interval '1 day',
       true, 0, false, false
FROM generate_series(1, :links) g;
SELECT setval(pg_get_serial_sequence('"Url"', 'id'), :links);

\echo [step] subscriptions
-- ---------- Subscriptions: plan fits the user's link count (free allows 50 links, starter 500, pro/business unlimited) ----------
-- >500 links: pro 70% / business 30% · 51–500: starter 60% / pro 40% · <=50: free 90% / starter 6% / pro 3% / business 1%.
INSERT INTO "Subscription"(id, user_id, plan_id, billing_cycle, status, started_at, current_period_end, updated_at)
SELECT md5('bench-sub-' || u.id)::uuid::text, u.id, p.id, 'MONTHLY', 'ACTIVE', u."createdAt",
       CASE WHEN u.plan_key = 'free' THEN NULL ELSE now() + interval '20 days' END, now()
FROM (SELECT us.id, us."createdAt",
             CASE WHEN n > 500 THEN CASE WHEN r < 0.7 THEN 'pro' ELSE 'business' END
                  WHEN n > 50  THEN CASE WHEN r < 0.6 THEN 'starter' ELSE 'pro' END
                  ELSE CASE WHEN r < 0.90 THEN 'free' WHEN r < 0.96 THEN 'starter' WHEN r < 0.99 THEN 'pro' ELSE 'business' END
             END AS plan_key
      FROM (SELECT us.id, us."createdAt", random() AS r, (SELECT count(*) FROM "Url" WHERE user_id = us.id) AS n FROM "User" us) us) u
JOIN "Plan" p ON p.key = u.plan_key;

\echo [step] clicks (drop indexes, insert)
-- ---------- Clicks ----------
-- Drop Click's secondary indexes during the bulk load and rebuild them after (much faster); definitions are read from the live schema.
CREATE TEMP TABLE click_indexes AS SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'Click' AND indexname <> 'Click_pkey';
DO $$ BEGIN
  IF (SELECT count(*) FROM click_indexes) = 0 THEN RAISE EXCEPTION 'Click has no secondary indexes: schema is not as migrated; fix it before seeding'; END IF;
END $$;
DO $$ DECLARE r record; BEGIN FOR r IN SELECT indexname FROM click_indexes LOOP EXECUTE format('DROP INDEX %I', r.indexname); END LOOP; END $$;

INSERT INTO "Click"(url_id, visitor_id, ip_address, clicked_at, browser, browser_version, operating_system, os_version,
                    device_type, device_name, platform, user_agent, country, state, city, latitude, longitude, timezone,
                    referrer, referer_host, utm_source, utm_medium, utm_campaign, is_qr_scan, is_unique, is_bot,
                    session_id, language, screen_resolution, network_type, redirect_status, redirect_ms)
SELECT
  1 + floor(:links * power(r.rp, 7.2))::bigint,
  'v' || floor(r.rv * (:clicks * 0.6))::bigint,
  (11 + floor(r.ri * 200))::int || '.' || floor(random() * 256)::int || '.' || floor(random() * 256)::int || '.' || (1 + floor(random() * 254))::int,
  CASE WHEN r.rs < 0.05
       THEN date_trunc('day', now() - ((ARRAY[7, 30, 60])[1 + floor(random() * 3)::int]) * interval '1 day') + (12 + 8 * random()) * interval '1 hour'
       ELSE date_trunc('day', now() - floor(r.rd * :days) * interval '1 day')
            + (CASE WHEN r.rh < 0.75 THEN 8 + 15 * random() ELSE 24 * random() END) * interval '1 hour'
  END,
  u.browser, u.browser_version, u.os, u.os_version,
  u.device_type, u.device_name, u.os, u.ua,
  g.country, g.state, g.city, g.lat, g.lon, g.tz,
  f.referrer, f.host, f.utm_source, f.utm_medium,
  CASE WHEN f.utm_source IS NOT NULL AND random() < 0.3 THEN 'spring_launch' END,
  random() < 0.05,
  random() < 0.60,
  random() < 0.07,
  'sess-' || floor(r.rv * (:clicks * 0.8))::bigint,
  g.lang, u.screen,
  CASE WHEN u.device_type = 'mobile' THEN (ARRAY['4g', '4g', '5g', 'wifi'])[1 + floor(random() * 4)::int] ELSE 'wifi' END,
  302,
  (2 + floor(random() * 40))::int
FROM (SELECT random() AS rp, random() AS rv, random() AS ri, random() AS rs, random() AS rd, random() AS rh,
             random() AS rg, random() AS ru, random() AS rf
      FROM generate_series(1, :clicks)) r
JOIN w_geo g ON r.rg >= g.lo AND r.rg < g.hi
JOIN w_ua  u ON r.ru >= u.lo AND r.ru < u.hi
JOIN w_ref f ON r.rf >= f.lo AND r.rf < f.hi;

\echo [step] fix link created_at
-- Clicks can't predate their link.
UPDATE "Url" u SET created_at = least(u.created_at, c.first_click - interval '1 day')
FROM (SELECT url_id, min(clicked_at) AS first_click FROM "Click" GROUP BY url_id) c
WHERE c.url_id = u.id AND c.first_click < u.created_at;

\echo [step] rebuild click indexes
DO $$ DECLARE r record; BEGIN FOR r IN SELECT indexdef FROM click_indexes LOOP EXECUTE r.indexdef; END LOOP; END $$;

\echo [step] hourly rollup
-- ---------- Rollups, computed from the clicks so they always match ----------
-- Same rules as the worker: total and unique exclude bots; buckets in UTC.
-- top_* = most frequent value in the bucket (the worker stores the latest value instead; finding F18).
INSERT INTO "UrlStatsHourly"(url_id, bucket_start, total_clicks, unique_clicks, bot_clicks, top_country, top_referrer, top_device)
SELECT url_id, date_trunc('hour', clicked_at) AT TIME ZONE 'UTC',
       count(*) FILTER (WHERE NOT is_bot), count(*) FILTER (WHERE NOT is_bot AND is_unique), count(*) FILTER (WHERE is_bot),
       mode() WITHIN GROUP (ORDER BY country), mode() WITHIN GROUP (ORDER BY referer_host), mode() WITHIN GROUP (ORDER BY device_type)
FROM "Click" GROUP BY 1, 2;

\echo [step] daily rollup
INSERT INTO "UrlStatsDaily"(url_id, bucket_date, total_clicks, unique_clicks, bot_clicks, top_country, top_referrer, top_device)
SELECT url_id, clicked_at::date,
       count(*) FILTER (WHERE NOT is_bot), count(*) FILTER (WHERE NOT is_bot AND is_unique), count(*) FILTER (WHERE is_bot),
       mode() WITHIN GROUP (ORDER BY country), mode() WITHIN GROUP (ORDER BY referer_host), mode() WITHIN GROUP (ORDER BY device_type)
FROM "Click" GROUP BY 1, 2;

COMMIT;

\echo [step] vacuum analyze
VACUUM ANALYZE "User", "Subscription", "Url", "Click", "UrlStatsHourly", "UrlStatsDaily";

\echo [step] summary
-- ---------- Summary ----------
SELECT 'users' AS item, count(*)::text AS value FROM "User"
UNION ALL SELECT 'links', count(*)::text FROM "Url"
UNION ALL SELECT 'links with >=1 click', count(DISTINCT url_id)::text FROM "Click"
UNION ALL SELECT 'clicks', count(*)::text FROM "Click"
UNION ALL SELECT 'hourly rollup rows', count(*)::text FROM "UrlStatsHourly"
UNION ALL SELECT 'daily rollup rows', count(*)::text FROM "UrlStatsDaily"
UNION ALL SELECT 'top 1% links share of clicks', round(100.0 * sum(n) FILTER (WHERE rk <= greatest(1, (SELECT count(*) FROM "Url") / 100)) / sum(n), 1)::text || '%'
  FROM (SELECT count(*) AS n, row_number() OVER (ORDER BY count(*) DESC) AS rk FROM "Click" GROUP BY url_id) t
UNION ALL SELECT 'top 20% links share of clicks', round(100.0 * sum(n) FILTER (WHERE rk <= (SELECT count(*) FROM "Url") / 5) / sum(n), 1)::text || '%'
  FROM (SELECT count(*) AS n, row_number() OVER (ORDER BY count(*) DESC) AS rk FROM "Click" GROUP BY url_id) t
UNION ALL SELECT 'bot %', round(100.0 * avg(is_bot::int), 1)::text FROM "Click"
UNION ALL SELECT 'unique %', round(100.0 * avg(is_unique::int), 1)::text FROM "Click"
UNION ALL SELECT 'mobile %', round(100.0 * avg((device_type = 'mobile')::int), 1)::text FROM "Click"
UNION ALL SELECT 'India %', round(100.0 * avg((country = 'India')::int), 1)::text FROM "Click"
UNION ALL SELECT 'max clicks on one link', max(n)::text FROM (SELECT count(*) AS n FROM "Click" GROUP BY url_id) t
UNION ALL SELECT 'plans (users) free/starter/pro/business', (SELECT string_agg(n::text, ' / ' ORDER BY sort_order) FROM (SELECT p.sort_order, count(s.id) AS n FROM "Plan" p LEFT JOIN "Subscription" s ON s.plan_id = p.id GROUP BY p.sort_order) t)
UNION ALL SELECT 'users over their plan link limit', (SELECT count(*)::text FROM "Subscription" s JOIN "PlanLimit" pl ON pl.plan_id = s.plan_id JOIN (SELECT user_id, count(*) AS n FROM "Url" GROUP BY 1) u ON u.user_id = s.user_id WHERE pl.max_urls IS NOT NULL AND u.n > pl.max_urls)
UNION ALL SELECT 'Click table+indexes', pg_size_pretty(pg_total_relation_size('"Click"'))
UNION ALL SELECT 'Click table only', pg_size_pretty(pg_relation_size('"Click"'))
UNION ALL SELECT 'bytes per click (table+indexes)', (pg_total_relation_size('"Click"') / greatest(1, (SELECT count(*) FROM "Click")))::text
UNION ALL SELECT 'Url table+indexes', pg_size_pretty(pg_total_relation_size('"Url"'))
UNION ALL SELECT 'database size', pg_size_pretty(pg_database_size(current_database()));
