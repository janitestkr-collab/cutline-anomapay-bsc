import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  optimizeDeps: {
    exclude: ['@anomaorg/arm-bindings'],
  },
  worker: {
    format: 'es',
    rollupOptions: {
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name.includes('network')) {
            return 'assets/network.worker.js';
          }
          if (chunkInfo.name.includes('arm')) {
            return 'assets/arm.worker.js';
          }
          return 'assets/[name]-[hash].js';
        },
      },
    },
  },
  build: {
    target: 'es2023',
    sourcemap: false,
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        manualChunks: undefined,
      },
    },
  },
  server: {
    headers: {
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  },
});
