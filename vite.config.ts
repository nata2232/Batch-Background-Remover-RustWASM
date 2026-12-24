import fs from 'node:fs';
import path from 'node:path';
import { cloudflare } from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';

const DEFAULT_SITE_ORIGIN = 'https://batch-background-remover.clouds-workers.workers.dev';

const BASE_SECURITY_HEADERS: Record<string, string> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

function readOrtVersion(rootDir: string): string {
  const ortPkgPath = path.join(rootDir, 'node_modules', 'onnxruntime-web', 'package.json');
  if (fs.existsSync(ortPkgPath)) {
    const parsed = JSON.parse(fs.readFileSync(ortPkgPath, 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && /^[0-9A-Za-z._-]+$/.test(parsed.version.trim())) {
      return parsed.version.trim();
    }
  }

  const rootPkgPath = path.join(rootDir, 'package.json');
  if (fs.existsSync(rootPkgPath)) {
    const parsed = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const declared = (parsed.dependencies?.['onnxruntime-web'] ?? '')
      .replace(/^[^0-9]+/, '')
      .trim();
    if (/^[0-9A-Za-z._-]+$/.test(declared)) {
      return declared;
    }
  }

  return '1.25.1';
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function extractHttpOrigin(
  rawUrl: string | undefined,
  options: { requireHttps?: boolean; label?: string } = {},
): string | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed || trimmed.startsWith('/')) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    if (options.label) {
      throw new Error(`[vite.config] Invalid ${options.label}: "${trimmed}"`);
    }
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    if (options.label) {
      throw new Error(
        `[vite.config] ${options.label} must use http(s) protocol (got "${trimmed}")`,
      );
    }
    return null;
  }
  if (options.requireHttps && parsed.protocol !== 'https:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error(
      `[vite.config] ${options.label ?? 'URL'} must use https:// in production builds (got "${trimmed}")`,
    );
  }
  return parsed.origin;
}

function resolvePinnedConnectOrigins(
  env: Record<string, string | undefined>,
  strictProduction = false,
): string[] | null {
  const rawModelBase = (env.VITE_MODEL_BASE_URL ?? '').trim();
  if (!rawModelBase) {
    return null;
  }

  const origins = ["'self'"];
  if (!rawModelBase.startsWith('/')) {
    const modelOrigin = extractHttpOrigin(rawModelBase, {
      requireHttps: strictProduction,
      label: strictProduction ? 'VITE_MODEL_BASE_URL' : undefined,
    });
    if (!modelOrigin) {
      return null;
    }
    origins.push(modelOrigin);
  }

  const ortOrigin = extractHttpOrigin(env.VITE_ORT_WASM_BASE_URL, {
    requireHttps: strictProduction,
    label: strictProduction ? 'VITE_ORT_WASM_BASE_URL' : undefined,
  });
  if (ortOrigin && !origins.includes(ortOrigin)) {
    origins.push(ortOrigin);
  }
  return origins;
}

function buildPreviewCsp(env: Record<string, string | undefined>): string {
  const connectOrigins = resolvePinnedConnectOrigins(env);
  const connectSrc = connectOrigins ? connectOrigins.join(' ') : "'self' https:";
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' blob: data:",
    `connect-src ${connectSrc}`,
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

/**
 * In Vite dev mode, dynamic `import('/ort/v<ver>/ort-wasm-*.mjs')` triggered by onnxruntime-web
 * inside a Web Worker hits Vite's public-directory import restriction. Serving `/ort/v<ver>/*`
 * directly before Vite's transform middleware mirrors Cloudflare Static Assets behavior.
 */
function serveOrtRuntimeDev(ortVersion: string): Plugin {
  const versionPrefix = `/ort/v${ortVersion}/`;
  const ortVersionDir = path.resolve(process.cwd(), 'public', 'ort', `v${ortVersion}`);

  return {
    name: 'serve-ort-runtime-dev',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url?.split('?')[0] ?? '';
        if (!rawUrl.startsWith(versionPrefix)) {
          next();
          return;
        }

        const relPath = rawUrl.slice(versionPrefix.length);
        const filename = path.basename(relPath);
        if (!filename || filename !== relPath || filename.includes('..')) {
          next();
          return;
        }

        const filePath = path.join(ortVersionDir, filename);
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
          next();
          return;
        }

        const contentType = filename.endsWith('.wasm')
          ? 'application/wasm'
          : 'application/javascript; charset=utf-8';
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        fs.createReadStream(filePath).pipe(res);
      });
    },
  };
}

/**
 * Generates `dist/_headers` with a pinned CSP `connect-src` directive whenever
 * `VITE_MODEL_BASE_URL` is configured, dropping the wildcard `https:` source.
 */
function pinProductionHeaders(env: Record<string, string | undefined>): Plugin {
  let outDir = path.resolve(process.cwd(), 'dist');
  let publicHeadersPath = path.resolve(process.cwd(), 'public', '_headers');

  return {
    name: 'pin-production-headers',
    apply: 'build',
    configResolved(resolved) {
      outDir = path.resolve(resolved.root, resolved.build.outDir);
      publicHeadersPath = path.resolve(resolved.root, 'public', '_headers');
    },
    closeBundle() {
      const pinnedOrigins = resolvePinnedConnectOrigins(env, true);
      if (!pinnedOrigins) {
        return;
      }

      const distHeadersPath = path.join(outDir, '_headers');
      const sourcePath = fs.existsSync(distHeadersPath) ? distHeadersPath : publicHeadersPath;
      if (!fs.existsSync(sourcePath)) {
        throw new Error(
          `[vite.config] Missing _headers file when pinning CSP connect-src (${sourcePath})`,
        );
      }

      const raw = fs.readFileSync(sourcePath, 'utf8').replaceAll('\r\n', '\n');
      const pinnedDirective = `connect-src ${pinnedOrigins.join(' ')}`;
      const connectWildcardRe = /connect-src 'self' https:(?=\s|;|$)/;
      if (!connectWildcardRe.test(raw)) {
        if (!raw.includes(pinnedDirective)) {
          throw new Error(
            `[vite.config] Unable to pin CSP connect-src in ${sourcePath}: expected placeholder "connect-src 'self' https:"`,
          );
        }
        return;
      }
      const updated = raw.replace(connectWildcardRe, pinnedDirective);

      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(distHeadersPath, updated, 'utf8');
    },
  };
}

/**
 * Rewrites canonical, Open Graph, robots.txt, and sitemap.xml URLs in `dist/` when a custom
 * `VITE_SITE_URL` origin is configured, making custom-domain deployments and forks zero-edit.
 */
function rewritePublicSiteOrigin(env: Record<string, string | undefined>): Plugin {
  let outDir = path.resolve(process.cwd(), 'dist');

  return {
    name: 'rewrite-public-site-origin',
    apply: 'build',
    configResolved(resolved) {
      outDir = path.resolve(resolved.root, resolved.build.outDir);
    },
    closeBundle() {
      const targetOrigin = extractHttpOrigin(env.VITE_SITE_URL, {
        requireHttps: true,
        label: 'VITE_SITE_URL',
      });
      if (!targetOrigin || targetOrigin === DEFAULT_SITE_ORIGIN) {
        return;
      }

      for (const relFile of ['index.html', 'robots.txt', 'sitemap.xml']) {
        const filePath = path.join(outDir, relFile);
        if (!fs.existsSync(filePath)) {
          continue;
        }
        const raw = fs.readFileSync(filePath, 'utf8');
        if (raw.includes(DEFAULT_SITE_ORIGIN)) {
          fs.writeFileSync(filePath, raw.replaceAll(DEFAULT_SITE_ORIGIN, targetOrigin), 'utf8');
        }
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const rootDir = process.cwd();
  const env = loadEnv(mode, rootDir, '');
  const ortVersion = readOrtVersion(rootDir);

  // Ensure resolveRuntimeAssetConfig(import.meta.env) sees VITE_ORT_VERSION even when passed as an object.
  if (!process.env.VITE_ORT_VERSION) {
    process.env.VITE_ORT_VERSION = ortVersion;
  }

  return {
    plugins: [
      serveOrtRuntimeDev(ortVersion),
      pinProductionHeaders(env),
      rewritePublicSiteOrigin(env),
      react(),
      tailwindcss(),
      ...(mode === 'test' ? [] : [cloudflare()]),
    ],
    define: {
      'import.meta.env.VITE_ORT_VERSION': JSON.stringify(ortVersion),
    },
    resolve: {
      conditions: ['onnxruntime-web-use-extern-wasm'],
    },
    server: {
      headers: BASE_SECURITY_HEADERS,
      fs: {
        allow: ['.'],
      },
    },
    preview: {
      headers: {
        ...BASE_SECURITY_HEADERS,
        'Content-Security-Policy': buildPreviewCsp(env),
      },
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
  };
});
