/**
 * Downloads the free MaxMind GeoLite2-City database.
 *
 * Usage:
 *   MAXMIND_LICENSE_KEY=YOUR_KEY node scripts/download-geodb.mjs
 *
 * The database is saved to:
 *   backend/data/GeoLite2-City.mmdb
 *
 * Sign up free at https://www.maxmind.com/en/geolite2/signup
 * Then generate a license key at: Account → Manage License Keys
 */

import { createWriteStream, mkdirSync, existsSync, renameSync, unlinkSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import { loadEnvironment } from '../src/config/environment.js';
loadEnvironment();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR  = path.resolve(__dirname, '..', 'data');
const DB_PATH   = path.join(DATA_DIR, 'GeoLite2-City.mmdb');
const TMP_PATH  = path.join(DATA_DIR, 'GeoLite2-City.mmdb.tmp');

const LICENSE_KEY = process.env.MAXMIND_LICENSE_KEY;

if (!LICENSE_KEY) {
  console.error([
    '',
    '  ❌  MAXMIND_LICENSE_KEY is not set.',
    '',
    '  Free sign-up:  https://www.maxmind.com/en/geolite2/signup',
    '  Then run:',
    '    $env:MAXMIND_LICENSE_KEY="your_key_here"',
    '    npm run geodb:download',
    '',
  ].join('\n'));
  process.exit(1);
}

mkdirSync(DATA_DIR, { recursive: true });

const DOWNLOAD_URL =
  `https://download.maxmind.com/app/geoip_download` +
  `?edition_id=GeoLite2-City&license_key=${LICENSE_KEY}&suffix=tar.gz`;

console.log('⬇️   Downloading GeoLite2-City database from MaxMind…');

// ─── Follow redirects ─────────────────────────────────────────────────────────

function getFollowingRedirects(url, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    function doGet(currentUrl, remaining) {
      https.get(currentUrl, (res) => {
        const { statusCode, headers } = res;

        if ([301, 302, 303, 307, 308].includes(statusCode)) {
          if (remaining <= 0) { reject(new Error('Too many redirects')); return; }
          res.resume(); // discard body, follow redirect
          doGet(headers.location, remaining - 1);
          return;
        }

        resolve(res);
      }).on('error', reject);
    }
    doGet(url, maxRedirects);
  });
}

// ─── Manual tar.gz extraction (no external packages needed) ──────────────────

async function download() {
  const res = await getFollowingRedirects(DOWNLOAD_URL);

  if (res.statusCode === 401) {
    throw new Error('License key rejected by MaxMind (401). Check your key.');
  }
  if (res.statusCode !== 200) {
    throw new Error(`MaxMind returned HTTP ${res.statusCode}`);
  }

  await new Promise((resolve, reject) => {
    const gunzip = createGunzip();
    res.pipe(gunzip);

    let writeStream = null;
    let buffer      = Buffer.alloc(0);
    let writing      = false; // are we currently streaming file bytes?
    let bytesLeft    = 0;

    gunzip.on('data', (chunk) => {
      if (writing) {
        // We are inside the .mmdb file's data blocks — write directly.
        if (chunk.length <= bytesLeft) {
          writeStream.write(chunk);
          bytesLeft -= chunk.length;
          if (bytesLeft === 0) writing = false;
        } else {
          // Last partial chunk of the file
          writeStream.write(chunk.slice(0, bytesLeft));
          bytesLeft = 0;
          writing = false;
        }
        return;
      }

      buffer = Buffer.concat([buffer, chunk]);

      // Parse TAR headers (each block = 512 bytes)
      while (buffer.length >= 512) {
        const header    = buffer.slice(0, 512);
        const name      = header.toString('utf8', 0, 100).replace(/\0/g, '').trim();
        const sizeOctal = header.toString('utf8', 124, 136).replace(/\0/g, '').trim();
        const size      = parseInt(sizeOctal, 8) || 0;

        buffer = buffer.slice(512); // consume this header block

        if (!name) continue; // padding / end-of-archive

        if (name.endsWith('.mmdb') && size > 0) {
          console.log(`📦  Found ${name} (${(size / 1024 / 1024).toFixed(1)} MB) — extracting…`);
          writeStream = createWriteStream(TMP_PATH);
          writeStream.on('error', reject);

          // Some file bytes may already be in the buffer
          const available = Math.min(size, buffer.length);
          if (available > 0) {
            writeStream.write(buffer.slice(0, available));
            buffer = buffer.slice(Math.ceil(size / 512) * 512);
          }
          bytesLeft = size - available;
          if (bytesLeft > 0) writing = true;
        } else {
          // Skip non-.mmdb entries
          const dataBlocks = Math.ceil(size / 512) * 512;
          buffer = buffer.slice(dataBlocks);
        }
      }
    });

    gunzip.on('end', () => {
      if (!writeStream) {
        reject(new Error('No .mmdb file found inside the archive. Check your license key and try again.'));
        return;
      }
      writeStream.end(() => {
        if (existsSync(DB_PATH)) unlinkSync(DB_PATH);
        renameSync(TMP_PATH, DB_PATH);
        resolve();
      });
    });

    gunzip.on('error', reject);
    res.on('error', reject);
  });
}

// ─── Run ──────────────────────────────────────────────────────────────────────

try {
  await download();
  console.log(`✅  Database saved to: ${DB_PATH}`);
  console.log('    Re-run this script weekly to keep the data current.');
} catch (err) {
  if (existsSync(TMP_PATH)) unlinkSync(TMP_PATH);
  console.error('❌  Download failed:', err.message);
  process.exit(1);
}
