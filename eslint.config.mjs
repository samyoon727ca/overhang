import tseslint from 'typescript-eslint';

export default [
  { ignores: ['dist/**', 'node_modules/**', '.overhang/**'] },
  ...tseslint.configs.recommended,
  { files: ['oracle/**/*.{ts,tsx,mts,js,mjs}'], rules: { 'no-restricted-imports': ['error', { patterns: [{ regex: '(^|/)src(/|$)', message: 'oracle/** must not import from src/**' }] }] } },
];
