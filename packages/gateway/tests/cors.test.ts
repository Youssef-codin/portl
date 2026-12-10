import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
    captureLogs,
    createSigningKey,
    fakeIdentity,
    type Gateway,
    products,
    type SigningKey,
    startGateway,
    stubProduct,
    WEB_ORIGINS,
} from './harness.ts';

captureLogs();

let key: SigningKey;
let identity: ReturnType<typeof fakeIdentity>;
let product: ReturnType<typeof stubProduct>;
let gateway: Gateway;

beforeAll(async () => {
    key = await createSigningKey('current');
    identity = fakeIdentity([key.jwk], () =>
        Response.json({ token: 'jwt' }, { headers: { 'access-control-allow-origin': '*' } }),
    );
    product = stubProduct();
    gateway = startGateway({ identityUrl: identity.url, upstreams: products(product.url) });
});
afterAll(() => {
    gateway.stop();
    identity.stop();
    product.stop();
});

const preflight = (path: string, origin: string) =>
    gateway.call(path, {
        method: 'OPTIONS',
        headers: {
            origin,
            'access-control-request-method': 'GET',
            'access-control-request-headers': 'authorization',
        },
    });

describe('preflight', () => {
    test("lets a product's web app get a token with its cookie", async () => {
        for (const origin of Object.values(WEB_ORIGINS)) {
            const response = await preflight('/auth/token', origin);
            expect(response.status).toBe(204);
            expect(response.headers.get('access-control-allow-origin')).toBe(origin);
            expect(response.headers.get('access-control-allow-credentials')).toBe('true');
            expect(response.headers.get('access-control-allow-methods')).toBe('GET');
        }
    });

    test("lets a product's web app call its own prefix only", async () => {
        const own = await preflight('/blndr/items', WEB_ORIGINS.blndr);
        expect(own.status).toBe(204);
        expect(own.headers.get('access-control-allow-origin')).toBe(WEB_ORIGINS.blndr);
        expect(own.headers.get('access-control-allow-headers')).toBe('authorization, content-type');

        const other = await preflight('/pay/invoices', WEB_ORIGINS.blndr);
        expect(other.headers.get('access-control-allow-origin')).toBeNull();
    });

    test.each([
        ['another site', '/auth/token', 'https://evil.example'],
        ['a lookalike', '/auth/token', 'https://blndr.example.com.evil.example'],
        ['plain HTTP', '/auth/token', 'http://blndr.example.com'],
        ['a sign-in path', '/auth/sign-in/email', WEB_ORIGINS.blndr],
        ['an account path', '/account/api/open', WEB_ORIGINS.blndr],
    ])('gives no CORS headers to %s', async (_, path, origin) => {
        const response = await preflight(path, origin);
        for (const name of response.headers.keys()) expect(name).not.toStartWith('access-control-');
    });

    test('does not reach the product or count against limits', async () => {
        const before = product.hits;
        await preflight('/blndr/items', WEB_ORIGINS.blndr);
        expect(product.hits).toBe(before);
    });
});

describe('responses', () => {
    test("name the product's origin, and replace whatever the upstream said", async () => {
        const response = await gateway.call('/auth/token', { headers: { origin: WEB_ORIGINS.topr } });
        expect(response.headers.get('access-control-allow-origin')).toBe(WEB_ORIGINS.topr);
        expect(response.headers.get('access-control-allow-credentials')).toBe('true');
        expect(response.headers.get('vary')).toContain('origin');
    });

    test('carry no CORS headers for another origin, even when the upstream sent some', async () => {
        const response = await gateway.call('/auth/token', { headers: { origin: 'https://evil.example' } });
        expect(response.headers.get('access-control-allow-origin')).toBeNull();
    });

    test("let the product's page read a refusal too", async () => {
        const response = await gateway.call('/blndr/items', { headers: { origin: WEB_ORIGINS.blndr } });
        expect(response.status).toBe(401);
        expect(response.headers.get('access-control-allow-origin')).toBe(WEB_ORIGINS.blndr);
    });

    test('reach the product with a valid token as before', async () => {
        const token = await key.token({ aud: ['blndr'] });
        const response = await gateway.call('/blndr/items', {
            headers: { origin: WEB_ORIGINS.blndr, authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get('access-control-allow-origin')).toBe(WEB_ORIGINS.blndr);
    });
});

describe('/account forwarding', () => {
    test('passes pages, assets and the account API to identity', async () => {
        for (const path of ['/account', '/account/sign-in?product=blndr', '/account/assets/a.js']) {
            const before = identity.requests.length;
            expect((await gateway.call(path)).status).toBe(200);
            const last = identity.requests.at(-1);
            expect(identity.requests.length).toBe(before + 1);
            expect(`${last?.url.pathname}${last?.url.search}`).toBe(path);
        }
    });

    test('passes a POST with its origin and cookie', async () => {
        await gateway.call('/account/api/open', {
            method: 'POST',
            headers: { origin: 'https://api.example.com', cookie: 'session=abc' },
            body: '{}',
        });
        const last = identity.requests.at(-1);
        expect(last?.method).toBe('POST');
        expect(last?.headers.get('origin')).toBe('https://api.example.com');
        expect(last?.headers.get('cookie')).toBe('session=abc');
    });

    test('does not treat a lookalike path as identity', async () => {
        expect((await gateway.call('/accounts/sign-in')).status).toBe(404);
    });
});
