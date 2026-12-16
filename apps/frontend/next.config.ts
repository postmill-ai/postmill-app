import { withSentryConfig } from '@sentry/nextjs/config';
import type { NextConfig } from 'next';
import { redirects } from './src/redirects.config';

// @next/bundle-analyzer is a devDependency — it does not exist in the pruned
// production image, where `next start` re-loads this (compiled) config. A
// top-level import would crash the prod server with MODULE_NOT_FOUND, so load
// it lazily and only for `ANALYZE=true` builds (same require-guard idiom as
// the helmet load in apps/backend/src/main.ts).
const withBundleAnalyzerFn: (config: NextConfig) => NextConfig =
  process.env.ANALYZE === 'true'
    ? // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('@next/bundle-analyzer')({ enabled: true })
    : (config: NextConfig) => config;

// The browser fetches the backend directly (NEXT_PUBLIC_BACKEND_URL). When the
// frontend and backend are served from different origins (e.g. the cross-origin
// dev split :4200 → :3000), that origin must be in connect-src or the browser
// blocks the request with "Failed to fetch" before it leaves the page. Same-origin
// deployments already covered by 'self'; adding it explicitly is harmless.
const isDev = process.env.NODE_ENV === 'development';

const backendOrigin = (() => {
  try {
    return new URL(process.env.NEXT_PUBLIC_BACKEND_URL!).origin;
  } catch {
    return '';
  }
})();

// A production build without NEXT_PUBLIC_BACKEND_URL bakes an empty origin into
// connect-src, and the browser then blocks EVERY backend call (site loads, login
// dies with CSP violations). Fail the build instead of shipping a broken app.
// (Observed in prod 2026-08-26 after an env-less `next build`.)
if (!isDev && !backendOrigin) {
  throw new Error(
    'NEXT_PUBLIC_BACKEND_URL is required for production builds (CSP connect-src). ' +
      'Build with the env loaded, e.g. `dotenv -e ../../.env -- next build`.'
  );
}

// Client-side Sentry events POST to the DSN's ingest origin
// (o<id>.ingest.<region>.sentry.io, or a self-hosted Sentry). Without it in
// connect-src the browser blocks every envelope (observed in prod 2026-09-05:
// Sentry enabled via NEXT_PUBLIC_SENTRY_DSN, zero events arriving). Derive it
// from the DSN so any Sentry install works; empty when Sentry is not configured.
const sentryOrigin = (() => {
  try {
    return process.env.NEXT_PUBLIC_SENTRY_DSN
      ? new URL(process.env.NEXT_PUBLIC_SENTRY_DSN).origin
      : '';
  } catch {
    return '';
  }
})();

const epureOrigin = (() => {
  try {
    return process.env.NEXT_PUBLIC_EPURE_DSN
      ? new URL(process.env.NEXT_PUBLIC_EPURE_DSN).origin
      : '';
  } catch {
    return '';
  }
})();

// Sentry adds significant build overhead (source-map upload, release creation)
// and should not run in local dev unless the developer explicitly configures it.
const sentryEnabled =
  !isDev ||
  (!!process.env.SENTRY_AUTH_TOKEN && !!process.env.NEXT_PUBLIC_SENTRY_DSN);

// Browser profiling (`Document-Policy: js-profiling`) is opt-in in development
// to avoid the runtime overhead on every local page load.
const profilingEnabled = !isDev || process.env.FRONTEND_PROFILING === '1';

const nextConfig: NextConfig = {
  // Next 16 blocks dev-only assets and HMR for origins other than localhost.
  // Loopback is a documented E2E target in both IPv4 (`127.0.0.1`) and IPv6
  // (`[::1]`, the bracketed WHATWG hostname) form, so allow those hosts. The
  // option is only consulted by the dev server; production is unaffected.
  allowedDevOrigins: ['127.0.0.1', '[::1]'],
  // Keep jsdom out of the server webpack bundle; it reads default-stylesheet.css
  // via fs at runtime and cannot be bundled by Next.js.
  serverExternalPackages: ['jsdom', 'isomorphic-dompurify', 'canvas'],
  experimental: {
    proxyTimeout: 90_000,
    // The app has multiple root layouts (one per route group) and no single
    // root layout, so an unmatched URL had no layout to compose a 404 from and
    // Next fell back to its built-in shell — which renders a bare `<html>` with
    // no `lang` (axe: html-has-lang). `global-not-found.tsx` owns the document.
    globalNotFound: true,
    // Note: the dev-only `experimental.turbopackMemoryLimit` was removed with the
    // Next 16.3 upgrade — 16.3 manages the Turbopack dev cache itself (on-disk
    // cache eviction), and the key is rejected as unrecognized.
  },
  async headers() {
    const headers: { key: string; value: string }[] = [
      {
        key: 'Content-Security-Policy',
        value: [
          "default-src 'self'",
          "script-src 'self' 'unsafe-eval' 'unsafe-inline' https://www.googletagmanager.com https://plausible.io https://js.stripe.com https://m.stripe.network",
          "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://js.stripe.com",
          "img-src 'self' data: blob: https:",
          "font-src 'self' data: https://fonts.gstatic.com",
          `connect-src 'self' ${backendOrigin} ${sentryOrigin} ${epureOrigin} https://plausible.io https://api.stripe.com https://m.stripe.network https://www.googletagmanager.com ws://localhost:* wss://*`,
          // Sentry Replay's compression worker boots from a blob: URL — without
          // worker-src the blob falls back to script-src and is blocked.
          "worker-src 'self' blob:",
          "frame-src 'self' https://js.stripe.com https://hooks.stripe.com",
          "frame-ancestors 'none'",
          "media-src 'self' data: blob: https:",
          "object-src 'none'",
        ].join('; '),
      },
    ];

    if (profilingEnabled) {
      headers.unshift({
        key: 'Document-Policy',
        value: 'js-profiling',
      });
    }

    // Provider brand icons under public/icons + public/ai-icons are static
    // assets referenced by the public integrations catalogue (and hot-linked
    // by the marketing site); Next serves `public/` with max-age=0 by default,
    // which turns every icon into a conditional request per page view.
    const iconCache = {
      key: 'Cache-Control',
      value: 'public, max-age=86400, stale-while-revalidate=604800',
    };
    return [
      {
        source: '/:path*',
        headers,
      },
      { source: '/icons/:path*', headers: [iconCache] },
      { source: '/ai-icons/:path*', headers: [iconCache] },
    ];
  },
  reactStrictMode: false,
  turbopack: {
    resolveAlias: {
      // @neynar/react references KaTeX's fonts without publishing them.
      'fonts/KaTeX_*': 'katex/dist/fonts/KaTeX_*',
    },
  },
  transpilePackages: ['crypto-hash', 'konva', 'react-konva'],
  // Browser maps stay off unless Epure needs them for secondary symbolication.
  productionBrowserSourceMaps: !!process.env.NEXT_PUBLIC_EPURE_DSN,

  // Custom webpack config to ensure sourcemaps are generated properly
  webpack: (config, { buildId, dev, isServer, defaultLoaders }) => {
    // Enable sourcemaps for both client and server in production
    if (!dev) {
      config.devtool = isServer ? 'source-map' : 'hidden-source-map';
    }

    return config;
  },
  redirects,
  async rewrites() {
    return [
      {
        source: '/uploads/:path*',
        destination: '/api/uploads/:path*',
      },
    ];
  },
};

const sentryConfig = {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,

  // Sourcemap configuration optimized for monorepo
  sourcemaps: {
    disable: false,
    // More comprehensive asset patterns for monorepo
    assets: [
      '.next/static/**/*.js',
      '.next/static/**/*.js.map',
      '.next/server/**/*.js',
      '.next/server/**/*.js.map',
    ],
    ignore: [
      '**/node_modules/**',
      '**/*hot-update*',
      '**/_buildManifest.js',
      '**/_buildManifest.js.map',
      '**/_ssgManifest.js',
      '**/_ssgManifest.js.map',
      '**/*.test.js',
      '**/*.spec.js',
    ],
    // With Epure enabled, maps remain on disk for the secondary upload. Client maps
    // are also served under /_next/static; this is expected for the open-source UI.
    deleteSourcemapsAfterUpload: !process.env.NEXT_PUBLIC_EPURE_DSN,
  },

  // Release configuration
  release: {
    create: true,
    finalize: true,
    // Use git commit hash for releases in monorepo
    name:
      process.env.VERCEL_GIT_COMMIT_SHA || process.env.GITHUB_SHA || undefined,
  },

  // NextJS specific optimizations for monorepo
  widenClientFileUpload: true,

  // Additional configuration
  telemetry: false,
  silent: process.env.NODE_ENV === 'production',
  debug: process.env.NODE_ENV === 'development',

  // Error handling for CI/CD
  errorHandler: (error: Error) => {
    console.warn('Sentry build error occurred:', error.message);
    console.warn(
      'This might be due to missing Sentry environment variables or network issues'
    );
    // Don't fail the build if Sentry upload fails in monorepo context
    return;
  },
};

const finalConfig = sentryEnabled
  ? withSentryConfig(nextConfig, sentryConfig)
  : nextConfig;

export default withBundleAnalyzerFn(finalConfig);
