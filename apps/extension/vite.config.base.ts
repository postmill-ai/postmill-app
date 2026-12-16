import react from '@vitejs/plugin-react';
import { resolve } from 'path';
import { ManifestV3Export } from '@crxjs/vite-plugin';
import { defineConfig, BuildOptions } from 'vite';
import tsconfigPaths from 'vite-tsconfig-paths';
import { stripDevIcons, crxI18n } from './custom-vite-plugins';
import manifest from './manifest.json';
import devManifest from './manifest.dev.json';
import pkg from './package.json';
import { providers } from './src/providers/provider.registry';
import { buildHostPermissions } from './src/manifest.host-permissions';

const isDev = process.env.NODE_ENV === 'development';
const backendUrl = process.env.NEXT_PUBLIC_BACKEND_URL;

// The service worker POSTs JSON to `${backendUrl}/integrations/extension-refresh`.
// Shipping a manifest without that host permission makes every scheduled refresh
// fail silently in the published extension, so fail the production build instead.
if (!isDev && !backendUrl) {
  throw new Error(
    'NEXT_PUBLIC_BACKEND_URL is required to build the extension: the production manifest must grant the configured backend host permission.'
  );
}

// set this flag to true, if you want localization support
const localize = false;

const merge: Partial<typeof devManifest> = isDev ? devManifest : {};

export const baseManifest = {
  ...manifest,
  permissions: [...(manifest.permissions || [])],
  version: pkg.version,
  ...merge,
  // The dev manifest's host permissions supplement the computed backend and
  // provider hosts instead of replacing them, as a spread after `host_permissions`
  // did before this fix.
  host_permissions: buildHostPermissions({
    backendUrl,
    providerPermissions: [
      ...providers.map((p) => p.hostPermission),
      ...(merge.host_permissions ?? []),
    ],
  }),
  ...(localize
    ? {
        name: '__MSG_extName__',
        description: '__MSG_extDescription__',
        default_locale: 'en',
      }
    : {}),
} as ManifestV3Export;

export const baseBuildOptions: BuildOptions = {
  sourcemap: isDev,
  emptyOutDir: !isDev,
};

export default defineConfig({
  envPrefix: ['NEXT_PUBLIC_', 'FRONTEND_URL', 'NEXT_PUBLIC_BACKEND_URL'],
  plugins: [
    tsconfigPaths(),
    react(),
    stripDevIcons(isDev),
    crxI18n({ localize, src: './src/locales' }),
  ],
  publicDir: resolve(__dirname, 'public'),
});
