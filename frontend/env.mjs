import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

// The shared root file is private. Return only the two explicit frontend settings.
// Do not use Vite loadEnv here: it interprets backend NODE_ENV as a Vite override.
export function frontendEnvironment(root, mode, injected = process.env) {
  const file = path.join(root, `.env.${mode}`);
  const values = ['development', 'production'].includes(mode) && fs.existsSync(file) ? parseEnv(fs.readFileSync(file, 'utf8')) : {};
  return {
    apiUrl: injected.VITE_API_URL || values.VITE_API_URL || '/api',
    proxyTarget: injected.DEV_API_PROXY_TARGET || values.DEV_API_PROXY_TARGET || 'http://127.0.0.1:5000',
  };
}
