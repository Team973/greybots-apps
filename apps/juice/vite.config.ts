import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// The dashboard is served by the Juice service on the Pi. In development,
// run the service (`uv run juice sim` in service/) and Vite proxies the API
// to it.
const service = process.env.JUICE_SERVICE ?? 'http://127.0.0.1:8973'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  },
  server: {
    port: 5180,
    proxy: {
      '/api': { target: service, ws: true }
    }
  }
})
