// packages/authentication lint: the repo's root flat config (typescript-eslint recommended,
// plus the two promise rules), with the same leading-underscore convention apps/api's config
// already uses for no-unused-vars. ESLint uses only the nearest config file, so this one
// re-exports the root's rather than replacing it.
import root from '../../eslint.config.mjs';

export default [
  ...root,
  {
    files: ['**/*.ts'],
    rules: {
      // `_name` means "deliberately unused" (an override required by a base class's method
      // signature, or a destructured property kept only to omit it from a `...rest`).
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
];
