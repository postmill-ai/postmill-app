import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  resolve: {
    alias: {
      '@postmill-ai/extension': path.resolve(__dirname, 'src'),
      '@postmill-ai/react': path.resolve(__dirname, '../../libraries/react-shared-libraries/src'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.spec.ts', 'src/**/*.test.ts'],
    exclude: ['node_modules', 'dist'],
  },
});
