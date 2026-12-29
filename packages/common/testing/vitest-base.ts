import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The shop's time zone, whatever the machine's: the apps work in local time.
// Set here so the test workers start with it.
process.env.TZ = 'America/Los_Angeles';

// What every app's unit tests share. An app's vitest.config.ts merges this
// into its own Vite config, so the tests resolve imports as the app does.
export default defineConfig({
    resolve: {
        alias: { '@testing': fileURLToPath(new URL('.', import.meta.url)) }
    },
    test: {
        environment: 'jsdom',
        include: ['test/**/*.test.ts'],
        setupFiles: [fileURLToPath(new URL('./setup.ts', import.meta.url))],
        restoreMocks: true,
        unstubGlobals: true
    }
});
