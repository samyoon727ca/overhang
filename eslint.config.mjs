import tseslint from 'typescript-eslint';
export default [
  { ignores: ['dist/**', 'node_modules/**', '.overhang/**'] },
  ...tseslint.configs.recommended,
  { files: ['oracle/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'], rules: {
    'no-restricted-imports': ['error', { patterns: [{ regex: '(^|/)src(/|$)', message: 'Oracle code must be independent of src.' }] }],
    'no-restricted-syntax': ['error', { selector: 'ImportExpression, TSImportEqualsDeclaration, TSImportType, CallExpression[callee.name="require"]', message: 'Use static ES imports in oracle code.' }],
  } },
];
