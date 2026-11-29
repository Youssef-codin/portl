import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { JWKS_PATH } from '@portl/auth-contract';
import { decodeProtectedHeader } from 'jose';
import {
    activateKey,
    RETIRE_AFTER_MS,
    replaceAllKeys,
    retireKeys,
    stageKey,
} from '../../identity/src/keys.ts';
import { BASE_URL, createHarness, type Harness } from '../../identity/tests/harness.ts';
import { bearer, captureLogs, type Gateway, products, serve, startGateway, stubProduct } from './harness.ts';

// The procedure in docs/key-rotation.md, with two gateways and their key caches sped up.
// Also the cooldown, which holds back any refresh: just after one, a gateway rejects a key it lacks.
const MAX_AGE_MS = 1000;

captureLogs();

let identity: Harness;
let identityServer: ReturnType<typeof serve>;
let product: ReturnType<typeof stubProduct>;
let jwksRequests = 0;

beforeAll(async () => {
    identity = await createHarness();
    identityServer = serve((request) => {
        if (new URL(request.url).pathname === JWKS_PATH) jwksRequests++;
        return identity.app.fetch(request);
    });
    product = stubProduct();
});
afterAll(async () => {
    identityServer.stop();
    product.stop();
    await identity.close();
});

const startGateways = (keys: { maxAgeMs: number; cooldownMs: number }) =>
    [1, 2].map(() =>
        startGateway(
            { identityUrl: identityServer.url, upstreams: products(product.url), issuer: BASE_URL },
            { keys },
        ),
    );

async function signIn(email: string) {
    const session = await identity.startSession('sign-up', email);
    await identity.call('/auth/open-product', { headers: session.headers, body: { product: 'blndr' } });
    return async () => {
        const response = await identity.call('/auth/token', { headers: session.headers });
        return ((await response.json()) as { token: string }).token;
    };
}

const statuses = (gateways: Gateway[], token: string) =>
    Promise.all(
        gateways.map(async (gateway) => (await gateway.call('/blndr/x', { headers: bearer(token) })).status),
    );

/** Lets the caches age, has a request start their refresh, and waits for it. */
async function refreshKeys(gateways: Gateway[], token: string) {
    await Bun.sleep(MAX_AGE_MS + 20);
    const target = jwksRequests + gateways.length;
    await statuses(gateways, token);
    const deadline = Date.now() + 3000;
    while (jwksRequests < target && Date.now() < deadline) await Bun.sleep(10);
    await Bun.sleep(50);
}

describe('key rotation drill', () => {
    test('rejects no request from start to finish', async () => {
        const token = await signIn('drill@example.com');
        const gateways = startGateways({ maxAgeMs: MAX_AGE_MS, cooldownMs: MAX_AGE_MS });
        try {
            const old = await token();
            expect(await statuses(gateways, old)).toEqual([200, 200]);

            await stageKey(identity.auth, identity.pool);
            await refreshKeys(gateways, old);
            expect(await statuses(gateways, old)).toEqual([200, 200]);

            await activateKey(identity.pool);
            const fresh = await token();
            expect(decodeProtectedHeader(fresh).kid).not.toBe(decodeProtectedHeader(old).kid);
            const fetched = jwksRequests;
            expect(await statuses(gateways, fresh)).toEqual([200, 200]);
            expect(await statuses(gateways, old)).toEqual([200, 200]);
            // The new key was already cached: nothing had to be fetched for it.
            expect(jwksRequests).toBe(fetched);

            await retireKeys(identity.pool, new Date(Date.now() + RETIRE_AFTER_MS));
            await refreshKeys(gateways, fresh);
            expect(await statuses(gateways, fresh)).toEqual([200, 200]);
            expect(await statuses(gateways, old)).toEqual([401, 401]);
        } finally {
            for (const gateway of gateways) gateway.stop();
        }
    });

    test('in an emergency, a restarted gateway refuses the leaked key at once', async () => {
        const token = await signIn('emergency@example.com');
        const keys = { maxAgeMs: 60_000, cooldownMs: 0 };
        const running = startGateways(keys);
        const leaked = await token();
        expect(await statuses(running, leaked)).toEqual([200, 200]);

        await replaceAllKeys(identity.auth, identity.pool);
        // Why the procedure restarts them: a cached key stays trusted.
        expect(await statuses(running, leaked)).toEqual([200, 200]);
        for (const gateway of running) gateway.stop();

        const restarted = startGateways(keys);
        try {
            expect(await statuses(restarted, leaked)).toEqual([401, 401]);
            expect(await statuses(restarted, await token())).toEqual([200, 200]);
        } finally {
            for (const gateway of restarted) gateway.stop();
        }
    });
});
