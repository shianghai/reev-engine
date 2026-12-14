import tseslint from '@typescript-eslint/eslint-plugin';
import parser from '@typescript-eslint/parser';

export default [
    { ignores: ['dist/**', 'node_modules/**'] },
    {
        files: ['src/**/*.ts', 'scripts/**/*.ts'],
        languageOptions: { parser, parserOptions: { ecmaVersion: 2022, sourceType: 'module' } },
        plugins: { '@typescript-eslint': tseslint },
        rules: {
            ...tseslint.configs['recommended'].rules,
            '@typescript-eslint/no-explicit-any': 'off',
            // Express request augmentation (`declare global { namespace Express }`) has no ES-module form.
            '@typescript-eslint/no-namespace': ['error', { allowDeclarations: true }],
            '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
            'no-empty': ['error', { allowEmptyCatch: true }],
        },
    },
];
