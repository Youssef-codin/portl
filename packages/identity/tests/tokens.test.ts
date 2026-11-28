import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type AccessTokenClaims, JWKS_PATH } from '@portl/auth-contract';
import { createLocalJWKSet, type JSONWebKeySet, jwtVerify } from 'jose';
import { BASE_URL, createHarness, type Harness } from './harness.ts';

let identity: Harness;

beforeAll(async () => {
    identity = await createHarness();
});
afterAll(() => identity.close());

async function jwks(): Promise<JSONWebKeySet> {
    const response = await identity.call(JWKS_PATH);
    expect(response.status).toBe(200);
    return (await response.json()) as JSONWebKeySet;
}

/** Verifies the way the gateway will: from the published keys only. */
async function accessToken(headers: Record<string, string>) {
    const response = await identity.call('/auth/token', { headers });
    expect(response.status).toBe(200);
    const { token } = (await response.json()) as { token: string };
    return jwtVerify<AccessTokenClaims>(token, createLocalJWKSet(await jwks()), {
        issuer: BASE_URL,
        algorithms: ['EdDSA'],
    });
}

function openProduct(headers: Record<string, string>, product: string) {
    return identity.call('/auth/open-product', { headers, body: { product } });
}

describe('access token', () => {
    test('carries the spec claims and nothing about the user beyond them', async () => {
        const session = await identity.startSession('sign-up', 'claims@example.com');
        const { payload, protectedHeader } = await accessToken(session.headers);

        expect(Object.keys(payload).sort()).toEqual(['aud', 'email_verified', 'exp', 'iat', 'iss', 'sub']);
        expect(payload.iss).toBe(BASE_URL);
        expect(payload.sub).toBe(session.userId);
        expect(payload.sub).toStartWith('usr_');
        expect(payload.aud).toEqual([]);
        expect(payload.email_verified).toBe(false);
        expect(payload.exp - payload.iat).toBe(15 * 60);
        expect(protectedHeader.alg).toBe('EdDSA');
        expect(protectedHeader.kid).toBeString();
    });

    test('is refused without a session', async () => {
        expect((await identity.call('/auth/token')).status).toBe(401);
        const forged = { authorization: 'Bearer not-a-session' };
        expect((await identity.call('/auth/token', { headers: forged })).status).toBe(401);
    });

    test('is not attached to get-session responses', async () => {
        const session = await identity.startSession('sign-up', 'header@example.com');
        const response = await identity.call('/auth/get-session', { headers: session.headers });
        expect(response.status).toBe(200);
        expect(response.headers.get('set-auth-jwt')).toBeNull();
    });
});

describe('audience', () => {
    test('lists the products the user has opened', async () => {
        const session = await identity.startSession('sign-up', 'products@example.com');

        expect((await openProduct(session.headers, 'blndr')).status).toBe(200);
        expect((await accessToken(session.headers)).payload.aud).toEqual(['blndr']);

        await openProduct(session.headers, 'nexuspay');
        const again = await openProduct(session.headers, 'blndr');
        expect(await again.json()).toEqual({ products: ['nexuspay', 'blndr'] });
        expect((await accessToken(session.headers)).payload.aud).toEqual(['nexuspay', 'blndr']);
    });

    test('belongs to the user, not to one session', async () => {
        const phone = await identity.startSession('sign-up', 'shared@example.com');
        await openProduct(phone.headers, 'nexuspay');
        const laptop = await identity.startSession('sign-in', 'shared@example.com');
        expect((await accessToken(laptop.headers)).payload.aud).toEqual(['nexuspay']);

        const stranger = await identity.startSession('sign-up', 'stranger@example.com');
        expect((await accessToken(stranger.headers)).payload.aud).toEqual([]);
    });

    test('records a product once under concurrent requests', async () => {
        const session = await identity.startSession('sign-up', 'race@example.com');
        const responses = await Promise.all(
            Array.from({ length: 5 }, () => openProduct(session.headers, 'blndr')),
        );
        expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200, 200]);

        const { rows } = await identity.pool.query(
            'select product from "productAccess" where "userId" = $1',
            [session.userId],
        );
        expect(rows).toEqual([{ product: 'blndr' }]);
    });

    test('only accepts known products from a signed-in user', async () => {
        const session = await identity.startSession('sign-up', 'unknown@example.com');
        expect((await openProduct(session.headers, 'admin')).status).toBe(400);
        expect((await openProduct({}, 'blndr')).status).toBe(401);
    });
});

describe('signing keys', () => {
    test('publishes public keys only', async () => {
        const { keys } = await jwks();
        expect(keys.length).toBeGreaterThan(0);
        for (const key of keys) {
            expect(key).toMatchObject({ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA' });
            expect(key).not.toHaveProperty('d');
        }
    });

    test('stores the private key encrypted', async () => {
        await jwks();
        const { rows } = await identity.pool.query('select "privateKey" from jwks');
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) expect(row.privateKey).not.toContain('Ed25519');
    });

    test('serves them at one path', async () => {
        expect((await identity.call('/auth/jwks')).status).toBe(404);
    });
});
