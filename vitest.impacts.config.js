import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';

// Headless runs that produce the published gene impacts (`pnpm impacts:*`).
// Vitest is only the runner, as in `vitest.measure.config.js`: it resolves
// `#lib` and TypeScript the way the app does, so the study code runs
// unmodified. See docs/design/published-gene-impacts-v1.md.
export default defineConfig({
  plugins: [svelte()],
  define: {
    __APP_VERSION__: JSON.stringify('impacts'),
  },
  test: {
    environment: 'node',
    include: ['tests/impacts/**/*.impacts.ts'],
    testTimeout: 900000,
  },
});
