import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  // Shared components (e.g. react-shared-libraries/form/button.tsx) have no
  // `React` binding and the base tsconfig sets no jsx mode — if the react
  // plugin's transform ever misses a file, esbuild's automatic runtime keeps
  // the suite from failing with "React is not defined".
  esbuild: { jsx: 'automatic' },
  resolve: {
    alias: {
      '@postmill-ai/helpers': path.resolve(__dirname, '../../libraries/helpers/src'),
      '@postmill-ai/react': path.resolve(__dirname, '../../libraries/react-shared-libraries/src'),
      '@postmill-ai/frontend': path.resolve(__dirname, 'src'),
      '@postmill-ai/nestjs-libraries': path.resolve(__dirname, '../../libraries/nestjs-libraries/src'),
      '@postmill-ai/provider-kernel': path.resolve(__dirname, '../../libraries/providers/kernel/src'),
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./vitest.setup.ts'],
    server: {
      deps: {
        fallbackCJS: true,
        // MUI v5 ships ESM files whose internal imports point at directories
        // (e.g. `@mui/utils/composeClasses`). Node's native ESM loader rejects
        // those with ERR_UNSUPPORTED_DIR_IMPORT, which breaks any spec that
        // loads CopilotKit's textarea (it depends on @mui/material). Inline the
        // affected packages so Vite's resolver handles them instead of Node.
        inline: [/@mui\//, /@copilotkit\/react-textarea/],
      },
    },
    include: [
      'src/components/analytics/**/*.spec.{ts,tsx}',
      'src/components/files/**/*.spec.{ts,tsx}',
      'src/components/errors/**/*.spec.{ts,tsx}',
      'src/components/ui/**/*.spec.{ts,tsx}',
      'src/components/launches/post-detail/*.spec.{ts,tsx}',
      'src/components/launches/calendar.spec.{ts,tsx}',
      'src/components/launches/launches.component.spec.{ts,tsx}',
      'src/components/launches/tags.component.spec.{ts,tsx}',
      'src/components/launches/separate.post.spec.{ts,tsx}',
      'src/components/launches/merge.post.spec.{ts,tsx}',
      'src/components/launches/import-debug-post.modal.spec.{ts,tsx}',
      'src/components/launches/time.table.spec.{ts,tsx}',
      'src/components/launches/helpers/*.spec.{ts,tsx}',
      'src/components/launches/calendar/**/*.spec.{ts,tsx}',
      'src/components/launches/generator/**/*.spec.{ts,tsx}',
      'src/components/dashboard/**/*.spec.{ts,tsx}',
      'src/components/settings/brand/**/*.spec.{ts,tsx}',
      'src/components/settings/media-providers/**/*.spec.{ts,tsx}',
      'src/components/shared/**/*.spec.{ts,tsx}',
      'src/components/ai/**/*.spec.{ts,tsx}',
      'src/components/settings/shortlinks/**/*.spec.{ts,tsx}',
      'src/components/settings/brand/**/*.spec.{ts,tsx}',
      'src/components/settings/comms/**/*.spec.{ts,tsx}',
      'src/components/settings/template-store/**/*.spec.{ts,tsx}',
      'src/components/settings/ai/**/*.spec.{ts,tsx}',
      'src/components/settings/shared/kit/*.spec.{ts,tsx}',
      'src/components/settings/shared/kit/descriptors/**/*.spec.{ts,tsx}',
      'src/components/settings/shared/kit/fields/**/*.spec.{ts,tsx}',
      'src/components/settings/vpn/**/*.spec.{ts,tsx}',
      'src/components/settings/storage/**/*.spec.{ts,tsx}',
      'src/components/settings/*.spec.{ts,tsx}',
      'src/components/settings/channels/*.spec.{ts,tsx}',
      'src/components/launches/continue.integration.spec.{ts,tsx}',
      'src/components/layout/use-permissions.spec.{ts,tsx}',
      'src/components/layout/check.payment.spec.{ts,tsx}',
      'src/components/layout/blur-me.spec.{ts,tsx}',
      'src/components/layout/use-ai-active.spec.{ts,tsx}',
      'src/components/layout/top.menu.spec.{ts,tsx}',
      'src/components/layout/layout.context.spec.{ts,tsx}',
      'src/components/layout/preferred-language.client.spec.{ts,tsx}',
      'src/components/layout/language.component.spec.{ts,tsx}',
      'src/components/layout/use-preferred-language-sync.spec.{ts,tsx}',
      'src/components/layout/prompt-modal.spec.{ts,tsx}',
      'src/components/layout/copilot.provider.spec.{ts,tsx}',
      'src/app/(app)/integrations/social/meta/meta-callbacks.route.spec.{ts,tsx}',
      'src/components/notifications/*.spec.{ts,tsx}',
      'src/components/settings/roles/**/*.spec.{ts,tsx}',
      'src/components/new-layout/layout.component.spec.{ts,tsx}',
      'src/components/new-layout/user-avatar-menu.spec.{ts,tsx}',
      'src/components/new-layout/bottom-tab-bar.spec.{ts,tsx}',
      'src/components/setup/**/*.spec.{ts,tsx}',
      'src/components/media-tools/designer/*.spec.{ts,tsx}',
      'src/components/media-tools/designer/sell-design/*.spec.{ts,tsx}',
      'src/components/media-tools/designer/panels/*.spec.{ts,tsx}',
      'src/components/media-tools/ai-designer/*.spec.{ts,tsx}',
      'src/components/media-tools/studio-kit/*.spec.{ts,tsx}',
      'src/components/media-tools/replicate/*.spec.{ts,tsx}',
      'src/components/media-tools/replicate/fields/*.spec.{ts,tsx}',
      'src/components/media-tools/heygen/*.spec.{ts,tsx}',
      'src/components/media-tools/*.spec.{ts,tsx}',
      'src/components/composer/picks.socials.component.spec.{ts,tsx}',
      'src/components/composer/manage.modal.spec.{ts,tsx}',
      'src/components/composer/composer.spec.{ts,tsx}',
      'src/components/composer/store.spec.{ts,tsx}',
      'src/components/composer/providers/*.spec.{ts,tsx}',
      'src/components/composer/bulk/*.spec.{ts,tsx}',
      'src/components/composer/content-qa/*.spec.{ts,tsx}',
      'src/components/composer/ghost-completion/*.spec.{ts,tsx}',
      'src/components/campaigns/**/*.spec.{ts,tsx}',
      'src/components/agent/**/*.spec.{ts,tsx}',
      'src/components/agents/**/*.spec.{ts,tsx}',
      'src/components/comments/**/*.spec.{ts,tsx}',
      'src/redirects.config.spec.ts',
      'src/proxy.spec.ts',
      'src/app/**/*.spec.{ts,tsx}',
      'src/components/auth/**/*.spec.{ts,tsx}',
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      include: [
        'src/components/analytics/**/*.{ts,tsx}',
      ],
      exclude: [
        'src/components/analytics/charts/*.tsx',
      ],
      // RATCHET FLOORS at measured coverage (analytics surface only). The prior
      // 95/80/65/95 gate was never CI-enforced (no `--coverage` in `pnpm run test`);
      // real coverage is ~70%. Floors lock in today's level so regressions fail CI;
      // TODO(tracked debt): raise toward 90+ as analytics specs are backfilled.
      thresholds: {
        statements: 69,
        branches: 62,
        functions: 58,
        lines: 69,
      },
    },
  },
});
