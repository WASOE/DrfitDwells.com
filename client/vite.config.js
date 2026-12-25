import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paymentContractCompiledPlugin } from './vite/paymentContractCompiledPlugin.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// https://vitejs.dev/config/
export default defineConfig(({ command, mode }) => {
  if (command === 'build') {
    const key = process.env.VITE_STRIPE_PUBLISHABLE_KEY
      || loadEnv(mode, __dirname, 'VITE_STRIPE_PUBLISHABLE_KEY').VITE_STRIPE_PUBLISHABLE_KEY;
    if (!/^pk_(live|test)_[A-Za-z0-9]+$/.test(key || '')) {
      throw new Error('Client build requires a valid VITE_STRIPE_PUBLISHABLE_KEY (pk_live_... or pk_test_...).');
    }
  }
  return {
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, '../shared')
    }
  },
  plugins: [
    react(),
    paymentContractCompiledPlugin(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.js',
      registerType: 'autoUpdate',
      includeAssets: ['media/branding/pwa/*.png'],
      manifest: {
        name: 'Drift & Dwells',
        short_name: 'Drift & Dwells',
        description: 'Drift & Dwells operations portal',
        theme_color: '#1a1a1a',
        background_color: '#ffffff',
        display: 'standalone',
        start_url: '/ops',
        scope: '/',
        lang: 'en',
        icons: [
          {
            src: '/media/branding/pwa/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: '/media/branding/pwa/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: '/media/branding/pwa/icon-512-maskable.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable'
          }
        ]
      },
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2,json,geojson,gpx,kml,webmanifest}'],
        globIgnores: [
          '**/assets/jspdf*.js',
          '**/assets/html2canvas*.js',
          '**/assets/Ops*.js',
          '**/assets/Maintenance*.js',
          '**/assets/AdminLogin*.js',
          '**/assets/CabinEdit*.js',
          '**/assets/ReviewEdit*.js',
          '**/assets/BookingsList*.js',
          '**/assets/BookingDetail*.js',
          '**/assets/CabinTypesList*.js',
          '**/assets/CabinTypeEdit*.js',
          '**/assets/ReviewsList*.js',
          // /land loads these only on first action; never precache for every visitor.
          '**/assets/three-*.js',
          '**/assets/land-game-*.js',
          '**/assets/land-game-*.css',
          // Live may not have this asset; exclude to avoid Workbox precaching 404s.
          '**/uploads/headers/cabin-memory-header.png'
        ]
      }
    })
  ],
  // react-helmet-async ships ESM that default-imports `invariant` (pure CJS).
  // Without pre-bundling, the browser loads invariant/browser.js and throws
  // "does not provide an export named 'default'".
  optimizeDeps: {
    include: ['react-helmet-async', 'invariant', 'shallowequal', 'prop-types', 'react-fast-compare']
  },
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: 'http://localhost:5000',
        changeOrigin: true
      },
      '/uploads': {
        target: 'http://localhost:5000',
        changeOrigin: true
      }
    }
  },
  build: {
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
    modulePreload: {
      resolveDependencies: (filename, deps) =>
        deps.filter(
          (d) =>
            !d.includes('datepicker') &&
            !d.includes('DayPicker') &&
            !d.includes('jspdf') &&
            !d.includes('html2canvas') &&
            !d.includes('/motion-') &&
            !d.includes('framer-motion') &&
            // /land loads these itself on first action; never warm them for every visitor.
            !d.includes('/three/') &&
            !d.includes('land-game')
        )
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/react/') || id.includes('/node_modules/react-dom/')) return 'vendor';
          // Avoid forcing framer-motion / react-datepicker into named chunks that Rollup
          // can incorrectly associate with the entry preface (keeps main thread parse smaller).
          // Named explicitly so vite-plugin-pwa's globIgnores and the modulePreload filter
          // above can match the /land-only chunks by a stable prefix.
          if (id.includes('/node_modules/three/')) return 'three';
          if (id.includes('/src/land/landGame')) return 'land-game';
          return undefined;
        }
      }
    }
  }
  };
});
