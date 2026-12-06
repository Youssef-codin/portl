import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Echo } from '@portl/stub-product';
import { type FakeGoogle, fakeGoogle, GOOGLE } from '../../identity/tests/google.ts';
import { BASE_URL, createHarness, type Harness, ORIGIN, PASSWORD } from '../../identity/tests/harness.ts';
import {
    bearer,
    captureLogs,
    type Gateway,
    products,
    serve,
    startGateway,
    startLimiter,
    stubProduct,
} from './harness.ts';

// The real identity service (and its Postgres) behind the gateway, with the stub as the product.
const logs = captureLogs();

let identity: Harness;
let identityServer: ReturnType<typeof serve>;
let product: ReturnType<typeof stubProduct>;
let gateway: Gateway;
let limits: Awaited<ReturnType<typeof startLimiter>>;
let google: FakeGoogle;

beforeAll(async () => {
    google = await fakeGoogle();
    identity = await createHarness({ rateLimit: true, google: GOOGLE });
    identityServer = serve(identity.app.fetch);
    product = stubProduct();
    limits = await startLimiter();
    gateway = startGateway(
        {
            identityUrl: identityServer.url,
            upstreams: products(product.url),
            issuer: BASE_URL,
            trustProxy: true,
        },
        { limiter: limits.limiter },
    );
});
afterAll(async () => {
    gateway.stop();
    limits.stop();
    identityServer.stop();
    product.stop();
    google.restore();
    await identity.close();
});

/** Each test client gets its own address, as Caddy would report it, and so its own rate limit. */
function auth(ip: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    return gateway.call(`/auth${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-forwarded-for': ip, 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}

const signUp = (ip: string, email: string, headers?: Record<string, string>) =>
    auth(ip, '/sign-up/email', { email, password: PASSWORD, name: 'sara' }, headers);

async function accessToken(ip: string, headers: Record<string, string>) {
    const response = await auth(ip, '/token', undefined, headers);
    expect(response.status).toBe(200);
    return ((await response.json()) as { token: string }).token;
}

describe('gateway with identity', () => {
    test('carries a web Google login through both redirects', async () => {
        const ip = '198.51.100.40';
        const started = await auth(
            ip,
            '/sign-in/social',
            { provider: 'google', callbackURL: ORIGIN },
            { origin: ORIGIN },
        );
        expect(started.status).toBe(200);
        const url = new URL(((await started.json()) as { url: string }).url);
        const cookies = (response: Response) =>
            response.headers
                .getSetCookie()
                .map((cookie) => cookie.split(';')[0])
                .join('; ');

        const code = await google.authorize({ sub: 'g-e2e', email: 'google@gmail.example' });
        const query = new URLSearchParams({ code, state: url.searchParams.get('state') as string });
        const back = await auth(ip, `/callback/google?${query}`, undefined, { cookie: cookies(started) });
        expect(back.status).toBe(302);
        expect(back.headers.get('location')).toBe(ORIGIN);

        const session = { cookie: cookies(back) };
        await auth(ip, '/open-product', { product: 'blndr' }, { ...session, origin: ORIGIN });
        const token = await accessToken(ip, session);
        const response = await gateway.call('/blndr/me', { headers: bearer(token) });
        expect(((await response.json()) as Echo).headers['x-email-verified']).toBe('true');
        expect(logs.join('\n')).not.toContain(code);
    });

    test('takes a client from sign-up to a product and back out', async () => {
        const ip = '198.51.100.1';
        const signedUp = await signUp(ip, 'client@example.com');
        expect(signedUp.status).toBe(200);
        const { token: raw, user } = (await signedUp.json()) as { token: string; user: { id: string } };
        const cookie = signedUp.headers
            .getSetCookie()
            .map((value) => value.split(';')[0])
            .join('; ');
        const session = { cookie, origin: ORIGIN };
        await auth(ip, '/open-product', { product: 'blndr' }, session);
        const token = await accessToken(ip, session);

        const response = await gateway.call('/blndr/orders', { method: 'POST', headers: bearer(token) });
        expect(response.status).toBe(200);
        const received = (await response.json()) as Echo;
        expect(received.path).toBe('/orders');
        expect(received.headers['x-user-id']).toBe(user.id);
        expect(received.headers['x-email-verified']).toBe('false');

        expect((await gateway.call('/pay/invoices', { headers: bearer(token) })).status).toBe(403);
        expect((await gateway.call('/blndr/orders', { headers: bearer(raw) })).status).toBe(401);

        expect((await auth(ip, '/sign-out', {}, session)).status).toBe(200);
        expect((await auth(ip, '/token', undefined, session)).status).toBe(401);

        const all = logs.join('\n');
        for (const secret of [PASSWORD, raw, cookie, token]) expect(all).not.toContain(secret);
    });

    test('keeps a web client signed in with its cookie', async () => {
        const ip = '198.51.100.2';
        const signedUp = await signUp(ip, 'web@example.com', { origin: ORIGIN });
        expect(signedUp.status).toBe(200);
        const cookie = signedUp.headers
            .getSetCookie()
            .map((value) => value.split(';')[0])
            .join('; ');
        await auth(ip, '/open-product', { product: 'topr' }, { cookie, origin: ORIGIN });
        const token = await accessToken(ip, { cookie });

        const response = await gateway.call('/pay/invoices', { headers: { ...bearer(token), cookie } });
        expect(response.status).toBe(200);
        expect(((await response.json()) as Echo).headers).not.toHaveProperty('cookie');

        const foreign = { cookie, origin: 'https://evil.example' };
        expect((await auth(ip, '/sign-out', {}, foreign)).status).toBe(403);
    });

    test("limits sign-ins by the client's address, not the proxy's", async () => {
        const signIn = (forwarded: string) =>
            auth(forwarded, '/sign-in/email', { email: 'nobody@example.com', password: PASSWORD });

        const statuses: number[] = [];
        // Different spoofed values ahead of the address the proxy appended.
        for (let i = 0; i < 4; i++) statuses.push((await signIn(`203.0.113.${i}, 198.51.100.3`)).status);
        expect(statuses).toEqual([401, 401, 401, 429]);

        expect((await signIn('198.51.100.4')).status).toBe(401);
    });

    test("adds its own limit of 10 a minute in front of identity's", async () => {
        const ip = '198.51.100.5';
        for (let i = 0; i < 10; i++) expect((await auth(ip, '/token')).status).toBe(401);
        const limited = await auth(ip, '/token');
        expect(limited.status).toBe(429);
        // Better Auth sends X-Retry-After, so this one came from the gateway.
        expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
        expect((await auth(ip, '/get-session')).status).toBe(200);
    });

    // The gateway counts exact paths only. That is safe while identity serves no other spelling.
    test('has no other spelling of a limited path that identity would serve', async () => {
        const variants = [
            '/token/',
            '//token',
            '/Token',
            '/tok%65n',
            '/sign-in//email',
            '/sign-in/email/',
            '/sign%2Din/email',
            '/Sign-up/email',
        ];
        for (const [i, path] of variants.entries()) {
            const body = path.includes('sign') ? { email: 'x@example.com', password: PASSWORD } : undefined;
            const response = await auth(`198.51.101.${i}`, path, body);
            expect([path, response.status]).toEqual([path, 404]);
        }
    });
});
