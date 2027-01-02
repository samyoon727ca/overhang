import tseslint from 'typescript-eslint';
export default [
  { ignores: ['dist/**', 'node_modules/**', '.overhang/**'] },
  ...tseslint.configs.recommended,
  { files: ['oracle/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'], rules: {
    'no-restricted-imports': ['error', { paths: ['module', 'node:module'], patterns: [{ regex: '(^|/)src(/|$)', message: 'Oracle code must be independent of src.' }] }],
    'no-restricted-syntax': ['error', { selector: 'ImportExpression, TSImportEqualsDeclaration, TSImportType, Identifier[name=/^(require|createRequire|getBuiltinModule)$/], Literal[value=/^(require|createRequire|getBuiltinModule)$/], TemplateElement[value.cooked=/^(require|createRequire|getBuiltinModule)$/]', message: 'Use static ES imports in oracle code.' }],
  } },
];
