export const MCP_KEY_PLACEHOLDER = 'snap_your_api_key_here';

export function mcpClientConfig({ platform, path, apiKey, apiBase, origin }) {
  const key = apiKey || MCP_KEY_PLACEHOLDER;
  if (platform === 'remote') {
    return JSON.stringify({ url: new URL(`${apiBase}/v1/mcp/sse`, origin).href, headers: { 'x-api-key': key } }, null, 2);
  }
  return JSON.stringify({ mcpServers: { pburls: { command: 'node', args: [path?.trim() || '/absolute/path/to/pburls/backend/bin/pburls-mcp.js'], env: { PBURLS_API_KEY: key } } } }, null, 2);
}

export function developerDate(value, fallback = 'Not used yet') {
  if (!value) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
