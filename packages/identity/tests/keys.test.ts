import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { ACCESS_TOKEN_TTL_SECONDS, JWKS_PATH } from '@portl/auth-contract';
import { createLocalJWKSet, decodeProtectedHeader, type JSONWebKeySet, jwtVerify } from 'jose';
import { activateKey, listKeys, RETIRE_AFTER_MS, replaceAllKeys, retireKeys, stageKey } from '../src/keys.ts';
import { createHarness, type Harness, ORIGIN, PASSWORD } from './harness.ts';

let identity: Harness;

beforeEach(async () => {
    identity = await createHarness();
});
afterEach(() => identity.close());

type Client = Pick<Harness, 'call'>;

async function token(headers: Record<string, string>, client: Client = identity): Promise<string> {
    const response = await client.call('/auth/token', { headers });
    expect(response.status).toBe(200);
    return ((await response.json()) as { token: string }).token;
}

const published = async (client: Client = identity) =>
    (await (await client.call(JWKS_PATH)).json()) as JSONWebKeySet;
const kids = async () => (await published()).keys.map((key) => key.kid).sort();
const verify = async (jwt: string, client?: Client) =>
    jwtVerify(jwt, createLocalJWKSet(await published(client)));
const kid = (jwt: string) => decodeProtectedHeader(jwt).kid;
const states = async () => Object.fromEntries((await listKeys(identity.pool)).map((k) => [k.id, k.state]));
const later = () => new Date(Date.now() + RETIRE_AFTER_MS);

describe('signing key rotation', () => {
    test('publishes a staged key before signing with it, and keeps the old one', async () => {
        const { headers } = await identity.startSession('sign-up', 'rotate@example.com');
        const before = await token(headers);
        const old = kid(before) as string;

        const next = await stageKey(identity.auth, identity.pool);
        expect(await kids()).toEqual([old, next].sort());
        expect(kid(await token(headers))).toBe(old);
        expect(await states()).toEqual({ [old]: 'signing', [next]: 'staged' });

        expect(await activateKey(identity.pool)).toBe(next);
        const after = await token(headers);
        expect(kid(after)).toBe(next);
        expect(await states()).toEqual({ [old]: 'previous', [next]: 'signing' });
        await verify(before);
        await verify(after);

        expect(await retireKeys(identity.pool, later())).toEqual([old]);
        expect(await kids()).toEqual([next]);
        await verify(after);
        await expect(verify(before)).rejects.toThrow();
    });

    test('keeps the old key until its last token has expired', async () => {
        await stageKey(identity.auth, identity.pool);
        await activateKey(identity.pool);
        await expect(retireKeys(identity.pool)).rejects.toThrow('may still be valid');
        const signing = (await listKeys(identity.pool)).find((key) => key.state === 'signing');
        const since = signing?.createdAt.getTime() as number;
        // The token lifetime alone is not enough, as clocks differ; then the last millisecond of the wait.
        for (const waited of [ACCESS_TOKEN_TTL_SECONDS * 1000, RETIRE_AFTER_MS - 1]) {
            const early = retireKeys(identity.pool, new Date(since + waited));
            await expect(early).rejects.toThrow('may still be valid');
        }
        expect(await kids()).toHaveLength(2);

        await retireKeys(identity.pool, new Date(since + RETIRE_AFTER_MS));
        expect(await kids()).toHaveLength(1);
    });

    test('refuses steps out of order', async () => {
        await expect(activateKey(identity.pool)).rejects.toThrow('No key is staged');
        // On an empty database the first key is created to sign, so the staged one does not.
        const next = await stageKey(identity.auth, identity.pool);
        expect((await states())[next]).toBe('staged');
        expect(await kids()).toHaveLength(2);
        await expect(stageKey(identity.auth, identity.pool)).rejects.toThrow('already staged');
        await expect(retireKeys(identity.pool, later())).rejects.toThrow('no old key');
    });

    test('can replace every key at once', async () => {
        const { headers } = await identity.startSession('sign-up', 'leak@example.com');
        const leaked = await token(headers);
        await stageKey(identity.auth, identity.pool);

        const next = await replaceAllKeys(identity.auth, identity.pool);
        expect(await kids()).toEqual([next]);
        expect(kid(await token(headers))).toBe(next);
        await expect(verify(leaked)).rejects.toThrow();
    });
});

describe('BETTER_AUTH_SECRET rotation', () => {
    test('keeps keys readable and signs everyone out', async () => {
        await identity.startSession('sign-up', 'secret@example.com');
        const web = await identity.call('/auth/sign-in/email', {
            headers: { origin: ORIGIN },
            body: { email: 'secret@example.com', password: PASSWORD },
        });
        const cookie = web.headers.get('set-cookie')?.split(';')[0] ?? '';
        const before = await token({ cookie });

        const secrets = [{ version: 1, value: 'the-second-secret-which-is-long-enough' }];
        const restarted = identity.start({ secrets });
        expect((await restarted.call('/auth/token', { headers: { cookie } })).status).toBe(401);
        const again = await restarted.startSession('sign-in', 'secret@example.com');
        const after = await token(again.headers, restarted);
        expect(kid(after)).toBe(kid(before));

        await stageKey(restarted.auth, identity.pool);
        await activateKey(identity.pool);
        await retireKeys(identity.pool, later());
        expect((await listKeys(identity.pool)).map((key) => key.secretVersion)).toEqual([1]);

        // Nothing needs the first secret any more.
        const finished = identity.start({ secret: secrets[0]?.value, secrets });
        await verify(await token(again.headers, finished), finished);
    });

    test('cannot drop the old secret while a key still needs it', async () => {
        const session = await identity.startSession('sign-up', 'early@example.com');
        await token(session.headers);
        const value = 'the-second-secret-which-is-long-enough';
        const early = identity.start({ secret: value, secrets: [{ version: 1, value }] });

        const again = await early.startSession('sign-in', 'early@example.com');

        const error = spyOn(console, 'error').mockImplementation(() => {});
        try {
            expect((await early.call('/auth/token', { headers: again.headers })).status).toBe(500);
        } finally {
            error.mockRestore();
        }
    });
});
