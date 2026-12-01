// apps/mobile lint: the repo's root flat config (typescript-eslint recommended, plus the two
// promise rules) with the two React hooks rules added. ESLint uses only the nearest config file, so
// this one re-exports the root's rather than replacing it. Not wired into CI (MDF-1663).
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
    },
  },
];
