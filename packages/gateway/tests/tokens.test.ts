import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SignJWT, UnsecuredJWT } from 'jose';
import {
    bearer,
    captureLogs,
    createSigningKey,
    fakeIdentity,
    type Gateway,
    ISSUER,
    products,
    type SigningKey,
    startGateway,
    stubProduct,
} from './harness.ts';

captureLogs();

let key: SigningKey;
let identity: ReturnType<typeof fakeIdentity>;
let product: ReturnType<typeof stubProduct>;
let gateway: Gateway;

beforeAll(async () => {
    key = await createSigningKey('current');
    identity = fakeIdentity([key.jwk]);
    product = stubProduct();
    gateway = startGateway({ identityUrl: identity.url, upstreams: products(product.url) });
});
afterAll(() => {
    gateway.stop();
    identity.stop();
    product.stop();
});

/** Calls blndr and checks that a refused request never reached it. */
async function status(headers: Record<string, string>) {
    const before = product.hits;
    const response = await gateway.call('/blndr/orders', { headers });
    expect(product.hits).toBe(response.status === 200 ? before + 1 : before);
    return response.status;
}

const statusFor = async (token: string | Promise<string>) => status(bearer(await token));

describe('token checks', () => {
    test('lets through a token naming the product', async () => {
        expect(await statusFor(key.token())).toBe(200);
        expect(await statusFor(key.token({ aud: 'blndr' }))).toBe(200);
        expect(await status({ authorization: `bearer ${await key.token()}` })).toBe(200);
    });

    test('answers 403 for the wrong product', async () => {
        expect(await statusFor(key.token({ aud: ['nexuspay'] }))).toBe(403);
        expect(await statusFor(key.token({ aud: [] }))).toBe(403);
        expect(await statusFor(key.token({ aud: undefined }))).toBe(403);
        expect(await statusFor(key.token({ aud: 'blndr-admin' }))).toBe(403);
    });

    test('answers 401 without a bearer token', async () => {
        const response = await gateway.call('/blndr/orders');
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toBe('Bearer');
        expect(await status({ authorization: 'Basic dXNlcjpwYXNz' })).toBe(401);
        expect(await status({ authorization: 'Bearer not.a.token' })).toBe(401);
        expect(await status({ cookie: `token=${await key.token()}` })).toBe(401);
    });

    test('answers 401 for an expired token, even for the wrong product', async () => {
        expect(await statusFor(key.token({}, { expiresAt: '-1s' }))).toBe(401);
        expect(await statusFor(key.token({ aud: ['nexuspay'] }, { expiresAt: '-1s' }))).toBe(401);
    });

    test('answers 401 for a token identity would not issue', async () => {
        expect(await statusFor(key.token({}, { issuer: `${ISSUER}/` }))).toBe(401);
        expect(await statusFor(key.token({}, { expiresAt: null }))).toBe(401);
        expect(await statusFor(key.token({ sub: undefined }))).toBe(401);
        expect(await statusFor(key.token({ sub: '' }))).toBe(401);
        expect(await statusFor(key.token({ email_verified: 'true' }))).toBe(401);
    });

    test('answers 401 for a signature it cannot trust', async () => {
        const sameId = await createSigningKey('current');
        const otherId = await createSigningKey('other');
        expect(await statusFor(sameId.token())).toBe(401);
        expect(await statusFor(otherId.token())).toBe(401);

        const claims = { sub: 'usr_test', aud: ['blndr'], email_verified: true };
        const unsigned = new UnsecuredJWT(claims).setIssuer(ISSUER).setExpirationTime('15m').encode();
        expect(await statusFor(unsigned)).toBe(401);

        // The public key used as an HMAC secret.
        const confused = new SignJWT(claims)
            .setProtectedHeader({ alg: 'HS256', kid: 'current' })
            .setIssuer(ISSUER)
            .setExpirationTime('15m')
            .sign(new TextEncoder().encode(String(key.jwk.x)));
        expect(await statusFor(confused)).toBe(401);
    });
});

describe('signing keys', () => {
    async function withGateway(
        keys: SigningKey[],
        timing: { maxAgeMs?: number; cooldownMs?: number },
        run: (gateway: Gateway, source: ReturnType<typeof fakeIdentity>) => Promise<void>,
    ) {
        const source = fakeIdentity(keys.map((k) => k.jwk));
        const own = startGateway(
            { identityUrl: source.url, upstreams: products(product.url) },
            { keys: timing },
        );
        try {
            await run(own, source);
        } finally {
            own.stop();
            source.stop();
        }
    }

    const statusFrom = async (own: Gateway, signedBy: SigningKey) =>
        (await own.call('/blndr/', { headers: bearer(await signedBy.token()) })).status;

    test('are fetched once and reused', async () => {
        await withGateway([key], {}, async (own, source) => {
            const statuses = await Promise.all(Array.from({ length: 5 }, () => statusFrom(own, key)));
            statuses.push(await statusFrom(own, key));
            expect(statuses).toEqual([200, 200, 200, 200, 200, 200]);
            expect(source.jwksRequests).toBe(1);
        });
    });

    test('are refetched for an unknown kid', async () => {
        const next = await createSigningKey('next');
        await withGateway([key], { cooldownMs: 0 }, async (own, source) => {
            expect(await statusFrom(own, key)).toBe(200);
            source.keys = [key.jwk, next.jwk];
            expect(await statusFrom(own, next)).toBe(200);
            expect(source.jwksRequests).toBe(2);
        });
    });

    test('are not refetched for made-up kids during the cooldown', async () => {
        const stranger = await createSigningKey('made-up');
        await withGateway([key], {}, async (own, source) => {
            expect(await statusFrom(own, key)).toBe(200);
            expect(await statusFrom(own, stranger)).toBe(401);
            expect(await statusFrom(own, stranger)).toBe(401);
            expect(source.jwksRequests).toBe(1);
        });
    });

    test('keep working when identity goes away', async () => {
        await withGateway([key], { maxAgeMs: 0, cooldownMs: 0 }, async (own, source) => {
            expect(await statusFrom(own, key)).toBe(200);
            source.stop();
            expect(await statusFrom(own, key)).toBe(200);
            await Bun.sleep(50);
            expect(await statusFrom(own, key)).toBe(200);
        });
    });

    test('drop a retired key once the cache is old', async () => {
        const next = await createSigningKey('next');
        await withGateway([key], { maxAgeMs: 0, cooldownMs: 0 }, async (own, source) => {
            expect(await statusFrom(own, key)).toBe(200);
            source.keys = [next.jwk];
            // The refresh runs behind the requests, which use the old keys until it lands.
            const deadline = Date.now() + 2000;
            let latest = await statusFrom(own, key);
            while (latest === 200 && Date.now() < deadline) {
                await Bun.sleep(10);
                latest = await statusFrom(own, key);
            }
            expect(latest).toBe(401);
        });
    });

    test('answer 503 while none have ever been fetched', async () => {
        await withGateway([], {}, async (own, source) => {
            expect(await statusFrom(own, key)).toBe(503);
            source.keys = [key.jwk];
            expect(await statusFrom(own, key)).toBe(200);
        });
    });
});
