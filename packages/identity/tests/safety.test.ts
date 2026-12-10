import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createApp } from '../src/app.ts';
import type { Auth } from '../src/auth.ts';
import {
    ACCOUNT_WEB_DIR,
    createHarness,
    type Harness,
    ORIGIN,
    PASSWORD,
    PRODUCT_ORIGINS,
} from './harness.ts';

let identity: Harness;

beforeAll(async () => {
    identity = await createHarness({ rateLimit: true });
});
afterAll(() => identity.close());

let nextIp = 0;
// The rate limiter keeps its counts per process, so each use takes a fresh address.
const freshIp = () => ({ 'x-forwarded-for': `203.0.113.${++nextIp}` });

const signUp = (email: string) =>
    identity.call('/auth/sign-up/email', {
        headers: freshIp(),
        body: { email, password: PASSWORD, name: 'safety' },
    });

async function captureOutput(run: () => Promise<void>) {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
        spyOn(console, method).mockImplementation(() => {}),
    );
    try {
        await run();
        return Bun.inspect(spies.flatMap((spy) => spy.mock.calls));
    } finally {
        for (const spy of spies) spy.mockRestore();
    }
}

/** Makes every insert into `table` fail the way a real constraint violation does. */
async function withBrokenInserts(table: string, run: () => Promise<void>) {
    await identity.pool.query(`alter table "${table}" add constraint broken check (false) not valid`);
    try {
        await run();
    } finally {
        await identity.pool.query(`alter table "${table}" drop constraint broken`);
    }
}

describe('logs', () => {
    test('never quote the password hash or the row when an account insert fails', async () => {
        const output = await captureOutput(() =>
            withBrokenInserts('account', async () => {
                expect((await signUp('hash@example.com')).status).toBeGreaterThanOrEqual(400);
            }),
        );

        expect(output).toContain('23514');
        expect(output).not.toContain('Failing row');
        expect(output).not.toContain('credential');
        expect(output).not.toContain(PASSWORD);
        expect(output).not.toContain('hash@example.com');
    });

    test('never quote the session token when a session insert fails', async () => {
        expect((await signUp('token@example.com')).status).toBe(200);
        const output = await captureOutput(() =>
            withBrokenInserts('session', async () => {
                const response = await identity.call('/auth/sign-in/email', {
                    headers: freshIp(),
                    body: { email: 'token@example.com', password: PASSWORD },
                });
                expect(response.status).toBe(500);
            }),
        );

        expect(output).toContain('23514');
        expect(output).not.toContain('Failing row');
        expect(output).not.toContain(PASSWORD);
        expect(output).not.toContain('token@example.com');
    });

    test('never quote a URL that Better Auth rejects', async () => {
        const rejected = 'https://untrusted.example/return?token=url-secret';
        const signIn = (headers: Record<string, string>, body: Record<string, string> = {}) =>
            identity.call('/auth/sign-in/email', {
                headers: { ...freshIp(), ...headers },
                body: { email: 'nobody@example.com', password: PASSWORD, ...body },
            });

        const output = await captureOutput(async () => {
            expect((await signIn({}, { callbackURL: rejected })).status).toBe(403);
            // With a cookie and no Origin, the Referer is checked in its place.
            expect((await signIn({ cookie: 'a=b', referer: rejected })).status).toBe(403);
        });

        expect(output).toContain('Invalid callbackURL');
        expect(output).toContain('Invalid origin');
        expect(output).not.toContain('url-secret');
        expect(output).not.toContain('untrusted.example');
    });

    test('keep an encoded line break in a failing path encoded', async () => {
        const app = createApp({ handler: () => Promise.reject(new Error('down')) } as unknown as Auth, {
            baseUrl: `${ORIGIN}/auth`,
            productOrigins: PRODUCT_ORIGINS,
            accountWebDir: ACCOUNT_WEB_DIR,
        });

        const output = await captureOutput(async () => {
            expect((await app.request(`${ORIGIN}/auth/%0Aforged`)).status).toBe(500);
        });

        expect(output).toContain('GET /auth/%0Aforged failed');
    });
});

describe('sign-up', () => {
    // The outbox (a later step) relies on this to stay atomic with the user row.
    test('leaves no user behind when the account cannot be written', async () => {
        await captureOutput(() =>
            withBrokenInserts('account', async () => {
                await signUp('atomic@example.com');
            }),
        );
        const { rows } = await identity.pool.query('select id from "user" where email = $1', [
            'atomic@example.com',
        ]);
        expect(rows).toEqual([]);
    });
});

describe('rate limit', () => {
    test('counts sign-in attempts per forwarded client address', async () => {
        const attempt = (headers: Record<string, string>) =>
            identity.call('/auth/sign-in/email', {
                headers,
                body: { email: 'nobody@example.com', password: PASSWORD },
            });
        const first = freshIp();

        const statuses: number[] = [];
        await captureOutput(async () => {
            for (let i = 0; i < 4; i++) statuses.push((await attempt(first)).status);
            statuses.push((await attempt(freshIp())).status);
        });
        expect(statuses).toEqual([401, 401, 401, 429, 401]);
    });
});
