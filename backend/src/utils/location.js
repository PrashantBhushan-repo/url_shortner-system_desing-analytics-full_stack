/**
 * IP geolocation — MaxMind GeoLite2-City (primary) with geoip-lite fallback.
 *
 * MaxMind GeoLite2 is more accurate than geoip-lite:
 *   - City accuracy:    ~75–80%  (vs ~50–70% with geoip-lite)
 *   - Timezone field:   included natively
 *   - Updated:          twice weekly (vs monthly for geoip-lite)
 *
 * To use MaxMind (recommended):
 *   1. Free sign-up: https://www.maxmind.com/en/geolite2/signup
 *   2. Generate a license key (Account → Manage License Keys)
 *   3. Add to .env:  MAXMIND_LICENSE_KEY=your_key_here
 *   4. Run:          node scripts/download-geodb.mjs
 *
 * If the database file is absent, the module falls back to geoip-lite
 * automatically — no crash, no manual intervention needed.
 */

import geoip from 'geoip-lite';
import { isIP } from 'node:net';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── Path to the MaxMind database file ────────────────────────────────────────

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MMDB_PATH = process.env.GEOIP_DATABASE_PATH || path.resolve(__dirname, '..', '..', 'data', 'GeoLite2-City.mmdb');

// ─── Load MaxMind reader (lazy, only if the .mmdb file exists) ───────────────

let maxmindReader = null; // WebServiceClient or Reader instance
let maxmindLoading = false;
let maxmindLoaded = false;

async function loadMaxMind() {
  if (maxmindLoaded || maxmindLoading) return;
  if (!existsSync(MMDB_PATH)) {
    // Database file not downloaded yet — will use geoip-lite fallback.
    maxmindLoaded = true;
    return;
  }
  maxmindLoading = true;
  try {
    const { Reader } = await import('@maxmind/geoip2-node');
    maxmindReader = await Reader.open(MMDB_PATH);
    console.log('[GeoIP] MaxMind GeoLite2-City database loaded ✅');
  } catch (err) {
    console.warn('[GeoIP] Failed to load MaxMind database, falling back to geoip-lite:', err.message);
  } finally {
    maxmindLoaded = true;
    maxmindLoading = false;
  }
}

// Trigger loading immediately so the reader is ready before the first click.
const maxmindReady = loadMaxMind();

// ─── IP normalisation / validation ───────────────────────────────────────────

export function normalizeIpAddress(value) {
  if (typeof value !== 'string') return null;
  let ip = value.trim().toLowerCase();

  // Strip IPv4-mapped IPv6 prefix (::ffff:1.2.3.4 or ::ffff:0102:0304)
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
    const hex = ip.match(/^([a-f0-9]{1,4}):([a-f0-9]{1,4})$/);
    if (hex) {
      const high = parseInt(hex[1], 16);
      const low  = parseInt(hex[2], 16);
      ip = `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
    }
  }

  return isIP(ip) ? ip : null;
}

export function isPublicIpAddress(value) {
  const ip = normalizeIpAddress(value);
  if (!ip) return false;

  // IPv6: only global unicast (2000::/3) excluding documentation (2001:db8::/32)
  if (isIP(ip) === 6) {
    return /^[23]/.test(ip) && !ip.startsWith('2001:db8:');
  }

  const [a, b, c] = ip.split('.').map(Number);
  return !(
    a === 0   ||                                    // 0.0.0.0/8
    a === 10  ||                                    // 10.0.0.0/8  (RFC 1918)
    a === 127 ||                                    // 127.0.0.0/8 (loopback)
    a >= 224  ||                                    // 224.0.0.0+  (multicast / reserved)
    (a === 100 && b >= 64  && b <= 127)  ||         // 100.64.0.0/10 (CGNAT)
    (a === 169 && b === 254)             ||         // 169.254.0.0/16 (link-local)
    (a === 172 && b >= 16  && b <= 31)   ||         // 172.16.0.0/12 (RFC 1918)
    (a === 192 && b === 0)               ||         // 192.0.0.0/24 (IANA special)
    (a === 192 && b === 168)             ||         // 192.168.0.0/16 (RFC 1918)
    (a === 198 && (b === 18 || b === 19))||         // 198.18.0.0/15 (benchmarking)
    (a === 198 && b === 51  && c === 100)||         // 198.51.100.0/24 (TEST-NET-2)
    (a === 203 && b === 0   && c === 113)           // 203.0.113.0/24 (TEST-NET-3)
  );
}

// ─── Lookup helpers ───────────────────────────────────────────────────────────

/**
 * Query MaxMind GeoLite2-City reader for a public IPv4/IPv6 address.
 * Returns a normalised result object or null on any failure.
 */
function lookupMaxMind(ip) {
  if (!maxmindReader) return null;
  try {
    const r = maxmindReader.city(ip);
    const ll = (
      typeof r.location?.latitude  === 'number' &&
      typeof r.location?.longitude === 'number' &&
      Math.abs(r.location.latitude)  <= 90  &&
      Math.abs(r.location.longitude) <= 180
    ) ? [r.location.latitude, r.location.longitude] : null;

    return {
      country:  r.country?.isoCode        || null, // 'IN'
      region:   r.subdivisions?.[0]?.isoCode || null, // 'MH'
      city:     r.city?.names?.en         || null, // 'Mumbai'
      timezone: r.location?.timeZone      || null, // 'Asia/Kolkata'
      ll,
    };
  } catch {
    // IP not found in database — return null, not an error.
    return null;
  }
}

/**
 * Query geoip-lite (fallback when MaxMind database is not available).
 */
function lookupGeoIpLite(ip) {
  try {
    const found = geoip.lookup(ip);
    if (!found) return null;
    const ll = (
      Array.isArray(found.ll) &&
      found.ll.length === 2 &&
      found.ll.every(Number.isFinite) &&
      Math.abs(found.ll[0]) <= 90 &&
      Math.abs(found.ll[1]) <= 180
    ) ? found.ll : null;

    return {
      country:  found.country  || null,
      region:   found.region   || null,
      city:     found.city     || null,
      timezone: found.timezone || null,
      ll,
    };
  } catch {
    return null;
  }
}

// ─── Resolver factory (exported for unit tests) ───────────────────────────────

/**
 * createLocationResolver(lookup, options) → async (ip) → result | null
 *
 * Wraps any lookup function with:
 *   - Private/reserved IP filtering (returns null instead of inventing a city)
 *   - A bounded LRU cache (default 10 000 entries, 1 hour TTL)
 *   - Short TTL for cache misses (5 minutes) to avoid stale negative entries
 *
 * @param {function} lookup  - Synchronous (ip) => result | null function
 * @param {object}   options
 * @param {number}   options.maxEntries - LRU cache size (default 10 000)
 * @param {number}   options.ttl        - Cache TTL in ms for hits (default 1 h)
 * @param {function} options.now        - Clock function for tests (default Date.now)
 */
export function createLocationResolver(
  lookup,
  { maxEntries = 10_000, ttl = 3_600_000, now = Date.now } = {},
) {
  const cache = new Map();

  return async (value) => {
    const ip = normalizeIpAddress(value);
    if (!isPublicIpAddress(ip)) return null;

    // LRU: check cache
    const cached = cache.get(ip);
    if (cached && cached.expires > now()) {
      // Refresh position (LRU touch)
      cache.delete(ip);
      cache.set(ip, cached);
      return cached.value;
    }
    cache.delete(ip);

    let result = null;
    try {
      result = await lookup(ip);
    } catch { /* Unresolved traffic stays unknown. */ }

    // Cache hit for ttl, cache miss for a shorter window (5 min max)
    const entryTtl = result ? ttl : Math.min(ttl, 300_000);
    cache.set(ip, { value: result, expires: now() + entryTtl });

    // Evict the oldest entry when over capacity
    if (cache.size > maxEntries) {
      cache.delete(cache.keys().next().value);
    }

    return result;
  };
}

// ─── Primary exported resolver ────────────────────────────────────────────────

/**
 * resolveGeoLocation(ip) → Promise<{ country, region, city, timezone, ll } | null>
 *
 * Uses MaxMind GeoLite2-City when the database is downloaded,
 * silently falls back to geoip-lite otherwise.
 *
 * Private/loopback/reserved IPs always return null.
 */
export const resolveGeoLocation = createLocationResolver(async (ip) => {
  // Do not cache an early fallback result while the more detailed reader opens.
  await maxmindReady;
  // MaxMind takes priority — better accuracy, includes timezone.
  if (maxmindReader) return lookupMaxMind(ip);
  // Fall back to geoip-lite if MaxMind database is not yet downloaded.
  return lookupGeoIpLite(ip);
});

/**
 * isMaxMindActive() → boolean
 * Useful for health checks and logging.
 */
export function isMaxMindActive() {
  return maxmindLoaded && maxmindReader !== null;
}

export async function locationDatabaseStatus() {
  await maxmindReady;
  return { provider: isMaxMindActive() ? 'maxmind' : 'geoip-lite', databasePresent: existsSync(MMDB_PATH) };
}
