import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import tailwindcss from 'tailwindcss'
import autoprefixer from 'autoprefixer'
import { nodePolyfills } from 'vite-plugin-node-polyfills'

// The dashboard lives in apps/dashboard. Vite serves it from there, and the dashboard
// reads the API through the /api proxy below, so the API never needs to be public.
const dashboard = path.resolve(__dirname, 'apps/dashboard')
const apiTarget = process.env.PHOENIX_API_URL ?? 'http://127.0.0.1:8788'
// The Hedera testnet API is a second process, so each network keeps its own vault, keys and state.
const hederaApiTarget = process.env.PHOENIX_API_URL_HEDERA ?? 'http://127.0.0.1:8790'

export default defineConfig({
  root: dashboard,
  plugins: [react(), nodePolyfills()],
  css: {
    postcss: {
      plugins: [tailwindcss({ config: path.join(dashboard, 'tailwind.config.js') }), autoprefixer()],
    },
  },
  resolve: {
    alias: {
      '@config': path.resolve(__dirname, 'config/index.ts'),
      '@phoenix/abis': path.resolve(__dirname, 'packages/adapters/src/generated/abis.ts'),
    },
    dedupe: ['react', 'react-dom'],
  },
  optimizeDeps: {
    include: [
      'react',
      'react-dom',
      'react-dom/client',
      'react/jsx-runtime',
      '@tanstack/react-query',
      'wagmi',
      'wagmi/chains',
      'wagmi/connectors',
      'viem',
      'viem/chains',
      'connectkit',
      'framer-motion',
      'lucide-react',
      'sonner',
      'clsx',
      'tailwind-merge',
      'vite-plugin-node-polyfills/shims/buffer',
      'vite-plugin-node-polyfills/shims/global',
      'vite-plugin-node-polyfills/shims/process',
    ],
  },
  server: {
    allowedHosts: true,
    cors: true,
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api/, ''),
      },
      '/hedera-api': {
        target: hederaApiTarget,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/hedera-api/, ''),
      },
    },
  },
})
