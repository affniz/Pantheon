import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const src = (pkg: string) => fileURLToPath(new URL(`./packages/${pkg}/src/index.ts`, import.meta.url));

/**
 * Pantheon keeps its database, configuration and plugins in ~/.pantheon, and code under
 * test falls back to it wherever a test does not say otherwise. Give every run an empty
 * home directory of its own, so that no test reads or changes the developer's.
 * Removed again by vitest.global-setup.ts.
 */
const home = mkdtempSync(join(tmpdir(), 'pantheon-test-home-'));
process.env['PANTHEON_TEST_HOME'] = home;

export default defineConfig({
    // Resolve workspace packages to their TypeScript sources, so tests never run
    // against a stale `dist/` build and the whole suite shares one module instance
    // of @pantheon/core (one database singleton, one set of mocks).
    resolve: {
        alias: {
            '@pantheon/core': src('core'),
            '@pantheon/shared': src('shared'),
        },
    },
    test: {
        include: ['packages/*/src/**/__tests__/**/*.test.ts'],
        globals: true,
        env: {
            HOME: home,
            // The Docker integration tests still need to find the developer's daemon
            DOCKER_CONFIG: process.env['DOCKER_CONFIG'] ?? join(homedir(), '.docker'),
        },
        globalSetup: ['./vitest.global-setup.ts'],
        // Use the forks pool (one child process per test file). Native addons such as
        // better-sqlite3 register per-environment cleanup hooks; with the vmThreads pool
        // a reused worker thread disposes a file's VM context while its `Database` objects
        // are still alive, and their later garbage collection aborts the whole worker
        // ("RemoveEnvironmentCleanupHook ... Assertion failed: (env) != nullptr").
        pool: 'forks',
        // Booting PGlite (PostgreSQL as WASM) takes ~2s in an idle process but 6–7s or
        // more when every fork boots one at once, which overran the 5s/10s defaults
        // whenever the machine was busy. These limits only bound a genuine hang.
        testTimeout: 30_000,
        hookTimeout: 60_000,
        // Closes every test SQLite handle after each file (see vitest.setup.ts).
        setupFiles: ['./vitest.setup.ts'],
    },
});
