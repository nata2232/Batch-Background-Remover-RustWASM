import fs from 'node:fs';
import path from 'node:path';
import { cloudflare } from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

/**
 * In Vite dev mode, dynamic `import('/ort/ort-wasm-*.mjs')` triggered by onnxruntime-web
 * inside a Web Worker hits Vite's public-directory import restriction. Serving `/ort/*`
 * directly before Vite's transform middleware mirrors Cloudflare Static Assets behavior.
 */
function serveOrtRuntimeDev(): Plugin {
  const ortDir = path.resolve(process.cwd(), 'public', 'ort');
  return {
    name: 'serve-ort-runtime-dev',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url?.split('?')[0] ?? '';
        if (!rawUrl.startsWith('/ort/')) {
          next();
          return;
        }
        const filename = path.basename(rawUrl);
        const filePath = path.join(ortDir, filename);
        if (!fs.existsSync(filePath)) {
          next();
          return;
        }
        const contentType = filename.endsWith('.wasm')
          ? 'application/wasm'
          : 'application/javascript; charset=utf-8';
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        fs.createReadStream(filePath).pipe(res);
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [
    serveOrtRuntimeDev(),
    react(),
    tailwindcss(),
    ...(mode === 'test' ? [] : [cloudflare()]),
  ],
  resolve: {
    conditions: ['onnxruntime-web-use-extern-wasm'],
  },
  server: {
    headers: ISOLATION_HEADERS,
    fs: {
      allow: ['..', '.'],
    },
  },
  preview: {
    headers: ISOLATION_HEADERS,
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['onnxruntime-web', 'libheif-js/libheif-wasm/libheif-bundle.mjs'],
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
}));
