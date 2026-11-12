import globals from 'globals';
import tseslint from 'typescript-eslint';

export default [
  {
    // Generated and build output are not linted (flat config ignores .eslintignore).
    ignores: ['node_modules/', 'dist/', 'build/', 'coverage/', 'backups/', 'src/generated/', 'public/uploads/'],
  },
  { files: ['**/*.{js,mjs,cjs,ts}'] },
  { languageOptions: { globals: { ...globals.node } } },
  ...tseslint.configs.recommended,
  {
    rules: {
      // Carried over from the legacy .eslintrc.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Plain Node CommonJS scripts and config files use require().
    files: ['**/*.cjs', '**/*.js'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    // jest.mock() factories are hoisted above imports and must use require().
    files: ['tests/**/*.ts'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
];
