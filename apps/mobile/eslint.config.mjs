// apps/mobile lint: the repo's root flat config (typescript-eslint recommended, plus the two
// promise rules) with the two React hooks rules added. ESLint uses only the nearest config file, so
// this one re-exports the root's rather than replacing it. Not wired into CI (MDF-1663, MDF-1664).
import reactHooks from 'eslint-plugin-react-hooks';
import root from '../../eslint.config.mjs';

export default [
  ...root,
  {
    files: ['**/*.ts', '**/*.tsx'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      // `_name` means "deliberately unused" (a callback's leading arguments, say).
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // Test files only, never source: a mock needs `any` to stand in for a type it does not build, and
    // a mock's `useFocusEffect: (cb) => useEffect(cb, [])` stands in for a library hook, so its
    // dependency list is not ours to check. `rules-of-hooks` still applies.
    files: ['**/*.test.ts', '**/*.test.tsx'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      'react-hooks/exhaustive-deps': 'off',
    },
  },
];
