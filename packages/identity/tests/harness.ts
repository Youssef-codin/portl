import { expect } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.ts';
import { type Auth, createAuth, migrate } from '../src/auth.ts';
import type { Config } from '../src/config.ts';
import { createPool } from '../src/db.ts';

// Deliberately not DATABASE_URL: Bun loads .env, which may point at a real database.
const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://portl:portl@localhost:5433/portl';

export const BASE_URL = 'http://localhost:3001/auth';
export const ORIGIN = 'http://localhost:3001';
export const PASSWORD = 'correct horse battery staple';
/** A stand-in for the built app, so identity's tests don't depend on a Vite build. */
export const ACCOUNT_WEB_DIR = fileURLToPath(new URL('./account-web', import.meta.url));
export const PRODUCT_ORIGINS = { topr: 'https://topr.example.com', blndr: 'https://blndr.example.com' };

export async function createHarness(overrides: Partial<Config> = {}, onUserChange?: () => void) {
    const database = `portl_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = createPool(ADMIN_URL);
    await admin.query(`create database ${database}`);

    const url = new URL(ADMIN_URL);
    url.pathname = `/${database}`;
    const config: Config = {
        databaseUrl: url.toString(),
        secret: 'test-secret-that-is-long-enough-to-pass',
        baseUrl: BASE_URL,
        productOrigins: PRODUCT_ORIGINS,
        accountWebDir: ACCOUNT_WEB_DIR,
        trustedOrigins: [],
        port: 0,
        rateLimit: false,
        ...overrides,
    };
    const pool = createPool(config.databaseUrl);

    async function close() {
        await pool.end();
        await admin.query(`drop database ${database} with (force)`);
        await admin.end();
    }

    try {
        await migrate(createAuth(config, pool, onUserChange), pool);
    } catch (error) {
        await close();
        throw error;
    }

    /** An identity process on this database, as after a restart with a changed config. */
    function start(changes: Partial<Config> = {}) {
        const changed = { ...config, ...changes };
        return client(createAuth(changed, pool, onUserChange), changed);
    }

    return { ...start(), pool, start, close };
}

export const cookieOf = (response: Response) =>
    response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(';')[0])
        .join('; ');

function client(auth: Auth, config: Config) {
    const app = createApp(auth, config);

    function call(path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) {
        const { body, headers = {} } = init;
        return app.request(new URL(path, ORIGIN).toString(), {
            method: body === undefined ? 'GET' : 'POST',
            headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    }

    /** Returns the headers a browser would send for the new session. */
    async function startSession(path: 'sign-up' | 'sign-in', email: string) {
        const response = await call(`/auth/${path}/email`, {
            body: { email, password: PASSWORD, ...(path === 'sign-up' && { name: 'sara' }) },
        });
        expect(response.status).toBe(200);
        const { token, user } = (await response.json()) as { token: string; user: { id: string } };
        return { token, userId: user.id, headers: { cookie: cookieOf(response), origin: ORIGIN } };
    }

    return { app, auth, call, startSession };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;
