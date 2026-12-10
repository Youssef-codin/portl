import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { decodeJwt } from 'jose';
import { checkDestination } from '../src/account/destination.ts';
import { createHarness, type Harness, ORIGIN, PRODUCT_ORIGINS } from './harness.ts';

let identity: Harness;

beforeAll(async () => {
    identity = await createHarness();
});
afterAll(() => identity.close());

const RETURN_TO = `${PRODUCT_ORIGINS.blndr}/where/they/were?tab=2`;

function destination(headers: Record<string, string> = {}, returnTo = RETURN_TO, product = 'blndr') {
    const query = new URLSearchParams({ product, return_to: returnTo });
    return identity.call(`/account/api/destination?${query}`, { headers });
}

function open(headers: Record<string, string>, body: Record<string, string> = {}) {
    return identity.call('/account/api/open', {
        headers,
        body: { product: 'blndr', return_to: RETURN_TO, ...body },
    });
}

async function audience(headers: Record<string, string>) {
    const response = await identity.call('/auth/token', { headers });
    return decodeJwt(((await response.json()) as { token: string }).token).aud;
}

describe('checkDestination', () => {
    test('accepts a URL on the named product origin, normalised', () => {
        expect(checkDestination(PRODUCT_ORIGINS, 'blndr', 'https://BLNDR.example.com:443/a/../b')).toEqual({
            product: 'blndr',
            returnTo: 'https://blndr.example.com/b',
        });
    });

    test.each([
        ['another product', 'topr', RETURN_TO],
        ['an unknown product', 'admin', RETURN_TO],
        ['no product', '', RETURN_TO],
        ['no return_to', 'blndr', ''],
        ['plain HTTP', 'blndr', 'http://blndr.example.com/'],
        ['another port', 'blndr', 'https://blndr.example.com:8443/'],
        ['a lookalike host', 'blndr', 'https://blndr.example.com.evil.example/'],
        ['credentials that hide the host', 'blndr', 'https://blndr.example.com@evil.example/'],
        ['credentials on the right host', 'blndr', 'https://user@blndr.example.com/'],
        ['a protocol-relative URL', 'blndr', '//evil.example/'],
        ['a backslash URL', 'blndr', '/\\evil.example/'],
        ['a relative path', 'blndr', '/where'],
        ['a script URL', 'blndr', 'javascript:alert(1)'],
    ])('refuses %s', (_, product, returnTo) => {
        expect(checkDestination(PRODUCT_ORIGINS, product, returnTo)).toBeUndefined();
    });
});

describe('GET /account/api/destination', () => {
    test('answers with the checked URL and no user when signed out', async () => {
        const response = await destination();
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            product: 'blndr',
            productName: 'Blndr',
            returnTo: RETURN_TO,
            user: null,
            opened: false,
            google: false,
        });
    });

    test('refuses a return_to off the product origin', async () => {
        const response = await destination({}, 'https://evil.example/');
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'bad_destination' });
    });

    test('shows the signed-in user and opens nothing', async () => {
        const session = await identity.startSession('sign-up', 'look@example.com');
        const body = await (await destination(session.headers)).json();
        expect(body).toMatchObject({ user: { name: 'sara', email: 'look@example.com' }, opened: false });
        expect(await audience(session.headers)).toEqual([]);
    });

    test('says so when the user already uses the product', async () => {
        const session = await identity.startSession('sign-up', 'regular@example.com');
        expect((await open(session.headers)).status).toBe(200);
        expect(await (await destination(session.headers)).json()).toMatchObject({ opened: true });
    });
});

describe('POST /account/api/open', () => {
    test('opens the product and answers with the checked return_to', async () => {
        const session = await identity.startSession('sign-up', 'open@example.com');
        const response = await open(session.headers);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ returnTo: RETURN_TO });
        expect(await audience(session.headers)).toEqual(['blndr']);
    });

    test('opens nothing for a bad return_to', async () => {
        const session = await identity.startSession('sign-up', 'bad@example.com');
        const response = await open(session.headers, { return_to: `${PRODUCT_ORIGINS.topr}/` });
        expect(response.status).toBe(400);
        expect(await audience(session.headers)).toEqual([]);
    });

    test('needs a session', async () => {
        const response = await open({ origin: ORIGIN });
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: 'signed_out' });
    });

    test.each([
        ['no Origin', undefined],
        ['a product origin', PRODUCT_ORIGINS.blndr],
        ['another site', 'https://evil.example'],
    ])('refuses a request from %s', async (_, origin) => {
        const session = await identity.startSession('sign-up', `${crypto.randomUUID()}@example.com`);
        const { origin: __, ...headers } = session.headers;
        const response = await open(origin ? { ...headers, origin } : headers);
        expect(response.status).toBe(403);
        expect(await audience(session.headers)).toEqual([]);
    });

    test('refuses a GET', async () => {
        const session = await identity.startSession('sign-up', 'get@example.com');
        expect((await identity.call('/account/api/open', { headers: session.headers })).status).toBe(404);
    });
});

describe('GET /account/api/products', () => {
    test("lists each product's name and web origin", async () => {
        expect(await (await identity.call('/account/api/products')).json()).toEqual({
            products: [
                { product: 'topr', name: 'topr', origin: PRODUCT_ORIGINS.topr },
                { product: 'blndr', name: 'Blndr', origin: PRODUCT_ORIGINS.blndr },
            ],
        });
    });
});

describe('the app', () => {
    test.each(['/account/sign-in', '/account/sign-up?product=topr', '/account/anything/else'])(
        'serves the same document at %s',
        async (path) => {
            const response = await identity.call(path);
            expect(response.status).toBe(200);
            expect(response.headers.get('content-type')).toContain('text/html');
            expect(await response.text()).toContain('<div id="root">');
        },
    );

    test('serves assets for a year', async () => {
        const response = await identity.call('/account/assets/app-abc123.js');
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    });

    test.each([
        '/account/assets/missing.js',
        '/account/assets/..%2Findex.html',
        '/account/assets/%2e%2e/%2e%2e/package.json',
    ])('finds nothing at %s', async (path) => {
        expect((await identity.call(path)).status).toBe(404);
    });

    test('can not be framed, and runs only its own scripts', async () => {
        const csp = (await identity.call('/account/sign-in')).headers.get('content-security-policy') ?? '';
        expect(csp).toContain("frame-ancestors 'none'");
        expect(csp).toContain("script-src 'self'");
        expect(csp).not.toContain('unsafe-inline');
        expect((await identity.call('/account/sign-in')).headers.get('x-frame-options')).toBe('DENY');
    });

    test('pages and API answers are never cached', async () => {
        expect((await identity.call('/account/sign-in')).headers.get('cache-control')).toBe('no-store');
        expect((await destination()).headers.get('cache-control')).toBe('no-store');
    });
});
