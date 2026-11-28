import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
  {
    // Ignore build output and the vendored example.
    ignores: ['dist/**', 'node_modules/**', 'examples/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      'no-console': 'off',
    },
  },
  {
    // Vanilla JS served to the browser and to tests of the frontend parser.
    files: ['public/**/*.js'],
    languageOptions: {
      globals: { ...globals.browser },
      parserOptions: { sourceType: 'module', ecmaVersion: 'latest' },
    },
  },
);
