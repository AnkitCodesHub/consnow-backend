// ESLint flat config. `npm run lint` only reports; `npm run lint:fix` may rewrite files.
import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'public/**', 'test/**'] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // Type-aware rules for the bugs that matter most in webhook / DB / push code:
      // a promise nobody awaits fails silently.
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          // node:test's describe()/test() return promises the runner itself awaits.
          allowForKnownSafeCalls: [
            { from: 'package', package: 'node:test', name: ['describe', 'test', 'it', 'suite'] },
          ],
        },
      ],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      // `_name` marks a parameter that is unused on purpose.
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // Existing code uses `any` on purpose (e.g. `req: any`); reported, not failing.
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
  {
    // Stream's library may be imported in exactly one file, so the chat service can be replaced.
    files: ['src/**/*.ts'],
    ignores: ['src/messaging/provider/stream-messaging.provider.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: [{ name: 'stream-chat', message: 'Only src/messaging/provider/stream-messaging.provider.ts may import Stream.' }] },
      ],
    },
  },
  {
    // Test doubles are typed loosely on purpose.
    files: ['src/**/*.spec.ts'],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
  {
    // New chat code is held to the stricter bar.
    files: ['src/messaging/**/*.ts'],
    ignores: ['src/messaging/**/*.spec.ts'],
    rules: { '@typescript-eslint/no-explicit-any': 'error' },
  },
);
