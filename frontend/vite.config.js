




import { defineConfig } from "vite";
import { fileURLToPath } from 'node:url';
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { frontendEnvironment } from './env.mjs';

const frontendRoot = fileURLToPath(new URL('.', import.meta.url));
const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));

export default defineConfig(({ mode }) => {
  const env = frontendEnvironment(repositoryRoot, mode);
  const target = env.proxyTarget;
  // Replace incoming forwarding headers at our local edge. Preserve the actual
  // socket client rather than accepting a caller-supplied location/IP claim.
  const configure = proxy => proxy.on('proxyReq', (proxyReq, req) => {
    proxyReq.setHeader('X-Forwarded-For', req.socket.remoteAddress || '127.0.0.1');
  });
  return {
    root: frontendRoot,
    // Read the selected root profile ourselves; never expose arbitrary VITE_* keys.
    envDir: false,
    envPrefix: [],
    define: { 'import.meta.env.VITE_API_URL': JSON.stringify(env.apiUrl) },
    plugins: [react(), tailwindcss()],
    // Lazy analytics routes otherwise discover these after startup and force a
    // full-page reload while their live Socket.IO connection is being opened.
    optimizeDeps: {
      include: ['react-leaflet', 'recharts', 'socket.io-client', 'topojson-client'],
    },
    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': { target, changeOrigin: true, configure },
        '/r/': { target, changeOrigin: true, configure },
        '/socket.io': { target, changeOrigin: true, ws: true },
      },
    },
  };
});
