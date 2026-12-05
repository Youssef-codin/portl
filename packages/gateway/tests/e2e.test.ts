import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Echo } from '@portl/stub-product';
import { BASE_URL, createHarness, type Harness, ORIGIN, PASSWORD } from '../../identity/tests/harness.ts';
import { bearer, captureLogs, type Gateway, products, serve, startGateway, stubProduct } from './harness.ts';

// The real identity service (and its Postgres) behind the gateway, with the stub as the product.
const logs = captureLogs();

let identity: Harness;
let identityServer: ReturnType<typeof serve>;
let product: ReturnType<typeof stubProduct>;
let gateway: Gateway;

beforeAll(async () => {
    identity = await createHarness({ rateLimit: true });
    identityServer = serve(identity.app.fetch);
    product = stubProduct();
    gateway = startGateway({
        identityUrl: identityServer.url,
        upstreams: products(product.url),
        issuer: BASE_URL,
        trustProxy: true,
    });
});
afterAll(async () => {
    gateway.stop();
    identityServer.stop();
    product.stop();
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
});
