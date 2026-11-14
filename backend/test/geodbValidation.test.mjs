import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/validate-geodb.mjs', import.meta.url));
test('GeoIP candidate validator rejects missing or corrupt databases', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pburls-geoip-'));
  try {
    for (const contents of [null, 'not a database', Buffer.alloc(1000)]) {
      const candidate = path.join(directory, 'candidate.mmdb');
      if (contents !== null) writeFileSync(candidate, contents);
      const result = spawnSync(process.execPath, [script, candidate], { encoding: 'utf8' });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /refusing to install candidate/);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('GeoIP candidate validator accepts the locally downloaded City database', t => {
  const candidate = fileURLToPath(new URL('../data/GeoLite2-City.mmdb', import.meta.url));
  if (!existsSync(candidate)) { t.skip('Optional licensed local database is absent'); return; }
  const result = spawnSync(process.execPath, [script, candidate], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
