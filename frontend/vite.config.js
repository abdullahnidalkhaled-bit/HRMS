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
  }
})
