import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server, Socket } from 'node:net';
import { connect, createServer } from 'node:net';
import { JWKS_PATH } from '@portl/auth-contract';
import { addressKey, createRateLimiter, createRedis, LIMITS } from '../src/limits.ts';
import {
    bearer,
    captureLogs,
    createSigningKey,
    fakeIdentity,
    type Gateway,
    products,
    type SigningKey,
    startGateway,
    startLimiter,
    stubProduct,
    TEST_REDIS_URL,
} from './harness.ts';

const logs = captureLogs();

let key: SigningKey;
let identity: ReturnType<typeof fakeIdentity>;
let product: ReturnType<typeof stubProduct>;
let first: Gateway;
let second: Gateway;
const limiters: Awaited<ReturnType<typeof startLimiter>>[] = [];

/** Two gateways, each with its own connection to the same counters, as in production. */
beforeAll(async () => {
    key = await createSigningKey('current');
    identity = fakeIdentity([key.jwk]);
    product = stubProduct();
    limiters.push(await startLimiter());
    limiters.push(await startLimiter(TEST_REDIS_URL, limiters[0]?.prefix));
    [first, second] = limiters.map(({ limiter }) => gatewayWith(limiter)) as [Gateway, Gateway];
});
afterAll(() => {
    for (const each of [first, second, identity, product]) each.stop();
    for (const each of limiters) each.stop();
});

function gatewayWith(limiter: Awaited<ReturnType<typeof startLimiter>>['limiter']) {
    return startGateway(
        { identityUrl: identity.url, upstreams: products(product.url), trustProxy: true },
        { limiter },
    );
}

const from = (ip: string) => ({ 'x-forwarded-for': ip });

/** Sends `count` requests at once, alternating between the two gateways. */
async function hammer(count: number, path: string, headers: Record<string, string>) {
    const responses = await Promise.all(
        Array.from({ length: count }, (_, i) => (i % 2 ? second : first).call(path, { headers })),
    );
    const statuses: Record<number, number> = {};
    for (const response of responses) statuses[response.status] = (statuses[response.status] ?? 0) + 1;
    return statuses;
}

describe('rate limits', () => {
    test("are the spec's", () => {
        expect(LIMITS).toEqual({ auth: 10, account: 60, jwks: 60, topr: 120, blndr: 120 });
    });

    test("holds a user's total across both gateways, per product", async () => {
        const headers = bearer(await key.token({ sub: 'usr_busy' }));
        const before = product.hits;
        expect(await hammer(150, '/pay/invoices', headers)).toEqual({ 200: 120, 429: 30 });
        expect(product.hits).toBe(before + 120);

        expect((await first.call('/blndr/orders', { headers })).status).toBe(200);
        const other = bearer(await key.token({ sub: 'usr_quiet' }));
        expect((await first.call('/pay/invoices', { headers: other })).status).toBe(200);
    });

    test('follows the user, not the address or the token', async () => {
        await hammer(120, '/blndr/orders', bearer(await key.token({ sub: 'usr_roaming' })));
        const fresh = await key.token({ sub: 'usr_roaming', email_verified: true });
        const response = await second.call('/blndr/orders', {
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
        expect((await first.call('/pay/invoices', { headers: bearer(allowed) })).status).toBe(200);
    });

    test('shares one count per address between sign-in, sign-up and token', async () => {
        const headers = from('198.51.100.20');
        const paths = ['/auth/sign-in/email', '/auth/sign-up/email', '/auth/token'];
        for (let i = 0; i < 10; i++) {
            const gateway = i % 2 ? second : first;
            expect((await gateway.call(paths[i % 3] as string, { method: 'POST', headers })).status).toBe(
                200,
            );
        }
        const before = identity.requests.length;
        for (const path of paths) {
            expect((await first.call(path, { method: 'POST', headers })).status).toBe(429);
        }
        expect(identity.requests.length).toBe(before);

        for (const path of ['/auth/sign-out', '/auth/get-session', JWKS_PATH]) {
            expect((await first.call(path, { headers })).status).toBe(200);
        }
        expect((await first.call('/auth/token', { headers: from('198.51.100.21') })).status).toBe(200);
    });

    test('allows 60 account page loads a minute per address, and any number of their assets', async () => {
        const headers = from('198.51.100.40');
        const pages = ['/account/sign-in', '/account/api/destination', '/account'];
        const statuses = [];
        for (let i = 0; i < 61; i++) {
            const gateway = i % 2 ? second : first;
            statuses.push((await gateway.call(pages[i % 3] as string, { headers })).status);
        }
        expect(statuses.filter((status) => status === 200)).toHaveLength(60);
        expect(statuses.at(-1)).toBe(429);
        expect((await first.call('/account/assets/index-abc.js', { headers })).status).toBe(200);
        expect((await first.call('/auth/sign-in/email', { method: 'POST', headers })).status).toBe(200);
    });

    test('allows 60 key fetches a minute per address', async () => {
        expect(await hammer(70, JWKS_PATH, from('198.51.100.30'))).toEqual({ 200: 60, 429: 10 });
        expect((await first.call(JWKS_PATH, { headers: from('198.51.100.31') })).status).toBe(200);
    });

    test('counts an IPv6 /64 as one address', async () => {
        for (let i = 1; i <= 10; i++)
            await first.call('/auth/token', { headers: from(`2001:db8:1:2::${i}`) });
        const status = async (ip: string) => (await second.call('/auth/token', { headers: from(ip) })).status;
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
        for (let i = 0; i < 20; i++) expect((await first.call('/healthz')).status).toBe(200);
        expect(logs.length).toBe(before);
    });
});

/** Stands between the gateway and Redis, so that a test can take Redis away and give it back. */
async function redisProxy() {
    const target = new URL(TEST_REDIS_URL);
    const sockets = new Set<Socket>();
    let mode: 'up' | 'silent' = 'up';
    let server: Server;
    let port = 0;

    function listen() {
        server = createServer((client) => {
            const redis = connect(Number(target.port || 6379), target.hostname);
            for (const socket of [client, redis]) {
                sockets.add(socket);
                socket.on('error', () => {});
                socket.on('close', () => {
                    client.destroy();
                    redis.destroy();
                });
            }
            client.on('data', (data) => mode === 'up' && redis.write(data));
            redis.on('data', (data) => mode === 'up' && client.write(data));
        });
        return new Promise<void>((resolve) => {
            server.listen(port, '127.0.0.1', () => {
                port = (server.address() as { port: number }).port;
                resolve();
            });
        });
    }

    function stop() {
        server.close();
        for (const socket of sockets) socket.destroy();
        sockets.clear();
    }

    await listen();
    // Keeps the password and database of the configured URL.
    const url = new URL(TEST_REDIS_URL);
    url.hostname = '127.0.0.1';
    url.port = String(port);

    return {
        url: url.href,
        stop,
        start: () => {
            mode = 'up';
            return listen();
        },
        /** Connections stay open but nothing gets through. */
        silence: () => {
            mode = 'silent';
        },
    };
}

describe('without Redis', () => {
    const signIn = (gateway: Gateway, ip: string) => gateway.call('/auth/token', { headers: from(ip) });

    async function statuses(gateway: Gateway, ip: string, count: number) {
        const seen = new Set<number>();
        for (let i = 0; i < count; i++) seen.add((await signIn(gateway, ip)).status);
        return [...seen];
    }

    async function until(check: () => Promise<boolean>) {
        const deadline = Date.now() + 5000;
        while (!(await check())) {
            if (Date.now() > deadline) throw new Error('timed out');
            await Bun.sleep(50);
        }
    }

    test('serves without limits, and limits again once it is back', async () => {
        const proxy = await redisProxy();
        const limits = await startLimiter(proxy.url);
        const gateway = gatewayWith(limits.limiter);
        try {
            expect(await statuses(gateway, '198.51.100.40', 11)).toEqual([200, 429]);

            proxy.stop();
            expect(await statuses(gateway, '198.51.100.40', 15)).toEqual([200]);
            const headers = bearer(await key.token({ sub: 'usr_outage' }));
            expect((await gateway.call('/pay/invoices', { headers })).status).toBe(200);
            expect((await gateway.call('/healthz')).status).toBe(200);
            expect(logs.filter((line) => line.includes('rate limits are off'))).toHaveLength(1);

            await proxy.start();
            await until(async () => (await signIn(gateway, '198.51.100.40')).status === 429);
            expect(logs.filter((line) => line.includes('rate limits are back on'))).toHaveLength(1);
        } finally {
            gateway.stop();
            limits.stop();
            proxy.stop();
        }
    });

    test('does not hold requests when Redis stops answering', async () => {
        const proxy = await redisProxy();
        const limits = await startLimiter(proxy.url);
        const gateway = gatewayWith(limits.limiter);
        try {
            proxy.silence();
            const started = performance.now();
            expect(await statuses(gateway, '198.51.100.41', 30)).toEqual([200]);
            // Waiting out the command timeout on each of the 30 would take 6 seconds.
            expect(performance.now() - started).toBeLessThan(3000);
        } finally {
            gateway.stop();
            limits.stop();
            proxy.stop();
        }
    });

    test('starts and serves when Redis was never there', async () => {
        const redis = createRedis('redis://127.0.0.1:1');
        const gateway = gatewayWith(createRateLimiter(redis));
        try {
            expect(await statuses(gateway, '198.51.100.42', 12)).toEqual([200]);
        } finally {
            gateway.stop();
            redis.disconnect();
        }
    });
});
