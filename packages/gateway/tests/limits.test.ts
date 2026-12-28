import { afterAll, afterEach, beforeAll, describe, expect, jest, spyOn, test } from 'bun:test';
import { JWKS_PATH } from '@portl/auth-contract';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { addressKey, createRateLimiter, LIMITS } from '../src/limits.ts';
import {
    bearer,
    captureLogs,
    createSigningKey,
    fakeIdentity,
    type Gateway,
    products,
    type SigningKey,
    startGateway,
    stubProduct,
} from './harness.ts';

const logs = captureLogs();

let key: SigningKey;
let identity: ReturnType<typeof fakeIdentity>;
let product: ReturnType<typeof stubProduct>;
let gateway: Gateway;

beforeAll(async () => {
    key = await createSigningKey('current');
    identity = fakeIdentity([key.jwk]);
    product = stubProduct();
    gateway = startGateway(
        { identityUrl: identity.url, upstreams: products(product.url), trustProxy: true },
        { limiter: createRateLimiter() },
    );
});
afterAll(() => {
    for (const each of [gateway, identity, product]) each.stop();
});

const from = (ip: string) => ({ 'x-forwarded-for': ip });

/** Sends `count` requests at once. */
async function hammer(count: number, path: string, headers: Record<string, string>) {
    const responses = await Promise.all(Array.from({ length: count }, () => gateway.call(path, { headers })));
    const statuses: Record<number, number> = {};
    for (const response of responses) statuses[response.status] = (statuses[response.status] ?? 0) + 1;
    return statuses;
}

describe('rate limits', () => {
    test("are the spec's", () => {
        expect(LIMITS).toEqual({ auth: 10, account: 60, jwks: 60, topr: 120, blndr: 120 });
    });

    test("holds a user's total, per product", async () => {
        const headers = bearer(await key.token({ sub: 'usr_busy' }));
        const before = product.hits;
        expect(await hammer(150, '/pay/invoices', headers)).toEqual({ 200: 120, 429: 30 });
        expect(product.hits).toBe(before + 120);

        expect((await gateway.call('/blndr/orders', { headers })).status).toBe(200);
        const other = bearer(await key.token({ sub: 'usr_quiet' }));
        expect((await gateway.call('/pay/invoices', { headers: other })).status).toBe(200);
    });

    test('follows the user, not the address or the token', async () => {
        await hammer(120, '/blndr/orders', bearer(await key.token({ sub: 'usr_roaming' })));
        const fresh = await key.token({ sub: 'usr_roaming', email_verified: true });
        const response = await gateway.call('/blndr/orders', {
            headers: { ...bearer(fresh), ...from('203.0.113.50') },
        });
        expect(response.status).toBe(429);
        expect(await response.json()).toEqual({ message: 'Too Many Requests' });
        const retryAfter = Number(response.headers.get('retry-after'));
        expect(retryAfter).toBeGreaterThan(0);
        expect(retryAfter).toBeLessThanOrEqual(60);
        expect(response.headers.get('x-request-id')).toBeString();
    });

    test('does not count requests that the token check rejects', async () => {
        const token = await key.token({ sub: 'usr_wrong_product', aud: ['blndr'] });
        expect(await hammer(130, '/pay/invoices', bearer(token))).toEqual({ 403: 130 });
        const allowed = await key.token({ sub: 'usr_wrong_product' });
        expect((await gateway.call('/pay/invoices', { headers: bearer(allowed) })).status).toBe(200);
    });

    test('shares one count per address between sign-in, sign-up and token', async () => {
        const headers = from('198.51.100.20');
        const paths = ['/auth/sign-in/email', '/auth/sign-up/email', '/auth/token'];
        for (let i = 0; i < 10; i++) {
            expect((await gateway.call(paths[i % 3] as string, { method: 'POST', headers })).status).toBe(
                200,
            );
        }
        const before = identity.requests.length;
        for (const path of paths) {
            expect((await gateway.call(path, { method: 'POST', headers })).status).toBe(429);
        }
        expect(identity.requests.length).toBe(before);

        for (const path of ['/auth/sign-out', '/auth/get-session', JWKS_PATH]) {
            expect((await gateway.call(path, { headers })).status).toBe(200);
        }
        expect((await gateway.call('/auth/token', { headers: from('198.51.100.21') })).status).toBe(200);
    });

    test('allows 60 account page loads a minute per address, and any number of their assets', async () => {
        const headers = from('198.51.100.40');
        const pages = ['/account/sign-in', '/account/api/destination', '/account'];
        const statuses = [];
        for (let i = 0; i < 61; i++) {
            statuses.push((await gateway.call(pages[i % 3] as string, { headers })).status);
        }
        expect(statuses.filter((status) => status === 200)).toHaveLength(60);
        expect(statuses.at(-1)).toBe(429);
        expect((await gateway.call('/account/assets/index-abc.js', { headers })).status).toBe(200);
        expect((await gateway.call('/auth/sign-in/email', { method: 'POST', headers })).status).toBe(200);
    });

    test('allows 60 key fetches a minute per address', async () => {
        expect(await hammer(70, JWKS_PATH, from('198.51.100.30'))).toEqual({ 200: 60, 429: 10 });
        expect((await gateway.call(JWKS_PATH, { headers: from('198.51.100.31') })).status).toBe(200);
    });

    test('counts an IPv6 /64 as one address', async () => {
        for (let i = 1; i <= 10; i++)
            await gateway.call('/auth/token', { headers: from(`2001:db8:1:2::${i}`) });
        const status = async (ip: string) =>
            (await gateway.call('/auth/token', { headers: from(ip) })).status;
        expect(await status('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe(429);
        expect(await status('2001:db8:1:3::1')).toBe(200);
    });

    test('writes each address one way', () => {
        expect(addressKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
        expect(addressKey('2001:0DB8:0000:0000:1:2:3:4')).toBe('2001:db8:0:0::/64');
        expect(addressKey('::1')).toBe('0:0:0:0::/64');
        expect(addressKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
        expect(addressKey('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64');
        expect(addressKey('192.0.2.1')).toBe('192.0.2.1');
        expect(addressKey('unknown')).toBe('unknown');
    });

    test('answers health checks without counting or logging them', async () => {
        const before = logs.length;
        for (let i = 0; i < 20; i++) expect((await gateway.call('/healthz')).status).toBe(200);
        expect(logs.length).toBe(before);
    });
});

describe('the limiter', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    test('allows the full limit again after a minute, and says how long is left', async () => {
        jest.useFakeTimers();
        const limiter = createRateLimiter();
        for (let i = 0; i < LIMITS.auth; i++) expect(await limiter.consume('auth', 'a')).toBeUndefined();
        expect(await limiter.consume('auth', 'a')).toBe(60);
        jest.advanceTimersByTime(45_000);
        expect(await limiter.consume('auth', 'a')).toBe(15);
        jest.advanceTimersByTime(15_000);
        for (let i = 0; i < LIMITS.auth; i++) expect(await limiter.consume('auth', 'a')).toBeUndefined();
        expect(await limiter.consume('auth', 'a')).toBe(60);
    });

    test('frees the counters of addresses that never come back', async () => {
        jest.useFakeTimers();
        const consume = spyOn(RateLimiterMemory.prototype, 'consume');
        try {
            const limiter = createRateLimiter();
            for (let i = 0; i < 5000; i++) await limiter.consume('auth', `address-${i}`);
            const store = consume.mock.contexts[0] as RateLimiterMemory;
            expect(store.dump().storage).toHaveLength(5000);
            jest.advanceTimersByTime(60_000);
            expect(store.dump().storage).toHaveLength(0);
        } finally {
            consume.mockRestore();
        }
    });
});
