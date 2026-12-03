import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: cloudflare.ignorePatterns,
  rules: {
    curly: 'off',
    'typescript/array-type': 'off',
    'unicorn/numeric-separators-style': 'off',
  },
  overrides: [
    {
      files: ['scripts/desktop.mjs'],
      globals: { ARGV: 'readonly', printerr: 'readonly' },
    },
    {
      files: ['scripts/install-launcher.mjs', 'src/server.ts'],
      rules: { 'no-console': 'off' },
    },
    // Scope the remaining baseline exceptions to files with existing violations.
    {
      files: ['src/pi.ts'],
      rules: {
        'typescript/no-unsafe-argument': 'off',
        'typescript/no-unsafe-assignment': 'off',
        'typescript/no-unsafe-member-access': 'off',
        'typescript/no-unsafe-return': 'off',
        'unicorn/prefer-number-properties': 'off',
      },
    },
    {
      files: ['src/actions.ts', 'src/app.tsx', 'src/pi.ts', 'src/repository-traces.tsx', 'src/server.ts', 'src/skills.ts'],
      rules: { 'typescript/no-unsafe-type-assertion': 'off' },
    },
    {
      files: ['src/inventory.ts', 'src/pi.ts', 'src/action-dialog.tsx', 'src/app.tsx'],
      rules: { 'typescript/no-non-null-assertion': 'off' },
    },
    {
      files: ['src/actions.ts', 'src/inventory.ts', 'src/server.ts', 'test/inventory.test.mjs'],
      rules: { 'typescript/use-unknown-in-catch-callback-variable': 'off' },
    },
    {
      files: ['src/server.ts'],
      rules: {
        'quality/no-unknown-returns': 'off',
        'typescript/no-misused-promises': 'off',
        'typescript/no-unsafe-argument': 'off',
      },
    },
    { files: ['src/skills.ts'], rules: { 'typescript/no-unsafe-argument': 'off' } },
    { files: ['src/cleanup.ts'], rules: { 'quality/no-known-value-widening': 'off' } },
    { files: ['src/app.tsx'], rules: { eqeqeq: 'off' } },
    { files: ['src/app.tsx', 'src/repository-traces.tsx'], rules: { 'react/set-state-in-effect': 'off' } },
    { files: ['src/traces.ts'], rules: { 'no-empty': 'off' } },
    { files: ['test/inventory.test.mjs'], rules: { 'no-promise-executor-return': 'off' } },
    { files: ['src/actions.ts', 'src/action-dialog.tsx'], rules: { 'unicorn/catch-error-name': 'off' } },
    { files: ['src/app.tsx', 'test/inventory.test.mjs'], rules: { 'unicorn/consistent-function-scoping': 'off' } },
    { files: ['src/inventory.ts', 'scripts/install-launcher.mjs'], rules: { 'unicorn/prefer-string-raw': 'off' } },
    { files: ['src/traces.ts', 'scripts/install-launcher.mjs'], rules: { 'unicorn/prefer-string-replace-all': 'off' } },
  ],
});
