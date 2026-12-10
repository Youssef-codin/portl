import { afterEach, beforeEach, spyOn } from 'bun:test';
import { connect } from 'node:net';
import { JWKS_PATH, type Product } from '@portl/auth-contract';
import { createLocalStub, type StubCredentials } from '@portl/stub-product';
import { exportJWK, generateKeyPair, type JWK, SignJWT } from 'jose';
import { type AppOptions, createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { createRateLimiter, createRedis, type RateLimiter } from '../src/limits.ts';

export const ISSUER = 'http://localhost:3000/auth';
// Deliberately not REDIS_URL: Bun loads .env, which may point somewhere else.
export const WEB_ORIGINS = { topr: 'https://topr.example.com', blndr: 'https://blndr.example.com' };
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379';
export const AWS: StubCredentials = {
    region: 'eu-central-1',
    accessKeyId: 'AKIDLOCALTEST',
    secretAccessKey: 'local-test-secret-key',
};

/** For tests that are not about rate limits. */
const unlimited: RateLimiter = { consume: async () => undefined };

export function serve(fetch: (request: Request) => Response | Promise<Response>) {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', development: false, fetch });
    return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** Keeps the gateway's log lines out of the test output and makes them available to assert on. */
export function captureLogs(): string[] {
    const lines: string[] = [];
    const spies: { mockRestore(): void }[] = [];
    beforeEach(() => {
        lines.length = 0;
        for (const method of ['log', 'error', 'warn'] as const) {
            spies.push(spyOn(console, method).mockImplementation((...args) => lines.push(args.join(' '))));
        }
    });
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });
    return lines;
}

export async function createSigningKey(kid: string) {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: 'EdDSA' };

    function token(
        claims: Record<string, unknown> = {},
        { issuer = ISSUER, expiresAt = '15m' as string | null } = {},
    ) {
        const jwt = new SignJWT({
            sub: 'usr_test',
            aud: ['topr', 'blndr'],
            email_verified: false,
            ...claims,
        })
            .setProtectedHeader({ alg: 'EdDSA', kid })
            .setIssuer(issuer)
            .setIssuedAt();
        if (expiresAt !== null) jwt.setExpirationTime(expiresAt);
        return jwt.sign(privateKey);
    }

    return { jwk, token };
}

export type SigningKey = Awaited<ReturnType<typeof createSigningKey>>;

/** Publishes `keys` and records every other request. */
export function fakeIdentity(keys: JWK[], respond: () => Response = () => Response.json({})) {
    const state = {
        keys,
        jwksRequests: 0,
        requests: [] as { method: string; url: URL; headers: Headers; body: string }[],
    };
    const server = serve(async (request) => {
        if (new URL(request.url).pathname === JWKS_PATH) {
            state.jwksRequests++;
            return Response.json({ keys: state.keys });
        }
        // Copied here: Bun discards unread headers once the response has gone.
        const headers = new Headers(request.headers);
        const { method } = request;
        state.requests.push({ method, url: new URL(request.url), headers, body: await request.text() });
        return respond();
    });
    return Object.assign(state, server);
}

export function stubProduct(credentials: StubCredentials = AWS) {
    const lambda = createLocalStub(credentials);
    const state = { hits: 0 };
    const server = serve((request) => {
        state.hits++;
        return lambda(request);
    });
    return Object.assign(state, server);
}

export function startGateway(
    { identityUrl, upstreams, ...rest }: Pick<Config, 'identityUrl' | 'upstreams'> & Partial<Config>,
    { limiter = unlimited, ...options }: AppOptions & { limiter?: RateLimiter } = {},
) {
    const config: Config = {
        port: 0,
        issuer: ISSUER,
        identityUrl,
        upstreams,
        webOrigins: WEB_ORIGINS,
        redisUrl: TEST_REDIS_URL,
        aws: AWS,
        trustProxy: false,
        ...rest,
    };
    const app = createApp(config, limiter, options);
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', development: false, fetch: app.fetch });
    const url = `http://127.0.0.1:${server.port}`;

    const call = (path: string, init: RequestInit = {}) =>
        fetch(`${url}${path}`, { redirect: 'manual', ...init });

    /** For request lines that `fetch` would tidy up before sending. */
    function raw(path: string, headers: Record<string, string> = {}): Promise<string> {
        return new Promise((resolve, reject) => {
            let response = '';
            const head = Object.entries({ host: `127.0.0.1:${server.port}`, ...headers, connection: 'close' })
                .map(([name, value]) => `${name}: ${value}`)
                .join('\r\n');
            const socket = connect(Number(server.port), '127.0.0.1', () =>
                socket.write(`GET ${path} HTTP/1.1\r\n${head}\r\n\r\n`),
            );
            socket.on('data', (chunk) => {
                response += chunk;
            });
            socket.on('end', () => resolve(response));
            socket.on('error', reject);
        });
    }

    return { url, call, raw, stop: () => server.stop(true) };
}

export type Gateway = ReturnType<typeof startGateway>;

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export const products = (url: string): Record<Product, string> => ({ topr: url, blndr: url });

/** A limiter on the test Redis, with counters of its own. */
export async function startLimiter(url = TEST_REDIS_URL, prefix = `portl:test:${crypto.randomUUID()}`) {
    const redis = createRedis(url);
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            redis.disconnect();
            // Not the URL, which may hold a password.
            reject(new Error(`no Redis at ${new URL(url).host}`));
        }, 3000);
        redis.once('ready', () => {
            clearTimeout(timer);
            resolve();
        });
    });
    return { limiter: createRateLimiter(redis, prefix), prefix, stop: () => redis.disconnect() };
}
