import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        root: '.',
        include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'],
        environment: 'node',
        globals: true,
        testTimeout: 10_000,
        coverage: {
            provider: 'v8',
            include: ['src/**/*.ts'],
            exclude: ['src/**/*.test.ts', 'src/types/**'],
        },
    },
});
