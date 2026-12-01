import { defineConfig } from 'vitest/config';

/**
 * Two kinds of test, one runner:
 *  - lib/**       pure functions, plain Node.
 *  - everything else renders a real screen/component. `react-native` is
 *    aliased to react-native-web so the actual component tree (View, Text,
 *    Pressable…) renders into jsdom and is queried with Testing Library. Only
 *    the native modules a screen reaches (expo-router, the API client) are
 *    mocked, per test, with vi.mock.
 */
export default defineConfig({
  esbuild: { jsx: 'automatic' },
  resolve: {
    alias: [{ find: /^react-native$/, replacement: 'react-native-web' }],
    dedupe: ['react', 'react-dom'],
  },
  test: {
    environment: 'jsdom',
    environmentMatchGlobs: [['lib/**', 'node']],
    include: ['**/*.test.{ts,tsx}'],
    exclude: ['node_modules/**'],
  },
});
