import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

test('Vite forwards the connected client IP and replaces spoofed location headers', async () => {
  const backend = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ forwarded: req.headers['x-forwarded-for'] }));
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const previous = process.env.DEV_API_PROXY_TARGET;
  process.env.DEV_API_PROXY_TARGET = `http://127.0.0.1:${backend.address().port}`;
  let vite;
  try {
    vite = await createServer({
      configFile: fileURLToPath(new URL('../vite.config.js', import.meta.url)),
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    });
    await vite.listen();
    for (const path of ['/api/location-test', '/r/location-test']) {
      const response = await fetch(`http://127.0.0.1:${vite.httpServer.address().port}${path}`, {
        headers: { 'X-Forwarded-For': '49.36.0.1', 'X-Real-IP': '49.36.0.1' },
      });
      assert.equal((await response.json()).forwarded, '127.0.0.1');
    }
  } finally {
    if (previous === undefined) delete process.env.DEV_API_PROXY_TARGET;
    else process.env.DEV_API_PROXY_TARGET = previous;
    await vite?.close();
    backend.closeAllConnections();
    await new Promise(resolve => backend.close(resolve));
  }
});
