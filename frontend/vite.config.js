import os from 'node:os'
import path from 'node:path'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// In development (and `vite preview`) the browser talks to the Vite server and /api is forwarded to the backend.
// That keeps every request same-origin: no CORS configuration is needed on the backend, and response headers the
// backend sends (Retry-After, x-request-id) stay readable by the app.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const proxy = {
    '/api': { target: env.VITE_DEV_PROXY_TARGET || 'http://localhost:3000', changeOrigin: true },
  }

  return {
    plugins: [react(), tailwindcss()],
    resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
    server: { port: 5173, proxy },
    preview: { port: 5173, proxy },
    build: {
      chunkSizeWarningLimit: 900,
    },
    // `npm test`: unit and component tests (jsdom). The network is replaced in the tests, never the app's own code.
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.js'],
      include: ['src/**/*.test.{js,jsx}'],
      css: false,
      restoreMocks: true,
      testTimeout: 20_000, // a test drives a lazily loaded page through real user events
      // Each integration file mounts the whole app and pays for transforming its lazily loaded pages. With one worker per logical CPU the files starve each other and the FIRST
      // lookup of a test intermittently outruns asyncUtilTimeout (every file passes on its own): a third of the CPUs keeps the timeouts meaningful instead of raising them.
      maxWorkers: Math.max(2, Math.floor(os.cpus().length / 3)),
    },
  }
})
