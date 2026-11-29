// Signing key rotation (docs/key-rotation.md). Better Auth publishes every row of `jwks` and signs with
// the newest by `createdAt`, so a key dated at the epoch is published before anything is signed with it.
import { ACCESS_TOKEN_TTL_SECONDS } from '@portl/auth-contract';
import { createJwk } from 'better-auth/plugins';
import type { Pool } from 'pg';
import { type Auth, SIGNING_KEY_OPTIONS } from './auth.ts';
import { db } from './db.ts';

const STAGED = new Date(0);
/** The last token signed with the old key has to expire first; the minute is for clock differences. */
export const RETIRE_AFTER_MS = (ACCESS_TOKEN_TTL_SECONDS + 60) * 1000;

export interface SigningKey {
    id: string;
    state: 'staged' | 'signing' | 'previous';
    createdAt: Date;
    /** The `BETTER_AUTH_SECRETS` version encrypting the private key; absent for `BETTER_AUTH_SECRET`. */
    secretVersion?: number;
}

/** A refusal whose message is safe to print. */
export class KeyRotationError extends Error {
    override name = 'KeyRotationError';
}

export async function listKeys(pool: Pool): Promise<SigningKey[]> {
    const rows = await db(pool)
        .selectFrom('jwks')
        .select(['id', 'createdAt', 'privateKey'])
        .orderBy('createdAt', 'desc')
        .execute();
    let signing = false;
    return rows.map(({ id, createdAt, privateKey }) => {
        let state: SigningKey['state'] = 'staged';
        if (createdAt.getTime() !== STAGED.getTime()) {
            state = signing ? 'previous' : 'signing';
            signing = true;
        }
        const version = privateKey.match(/^"\$ba\$(\d+)\$/)?.[1];
        return { id, state, createdAt, secretVersion: version === undefined ? undefined : Number(version) };
    });
}

/** Generated and encrypted by Better Auth; inserted with `createdAt` in one step, so it never signs early. */
async function addKey(auth: Auth, createdAt: Date): Promise<string> {
    const context = await auth.$context;
    // createJwk only reads `context` from the endpoint context it is typed to take.
    const endpoint = { context } as unknown as Parameters<typeof createJwk>[0];
    const { id } = await createJwk(endpoint, {
        ...SIGNING_KEY_OPTIONS,
        adapter: {
            createJwk: (key) => context.adapter.create({ model: 'jwks', data: { ...key, createdAt } }),
        },
    });
    return id;
}

/** Publishes a new key without signing with it. */
export async function stageKey(auth: Auth, pool: Pool): Promise<string> {
    // Creates the first key if there is none: a staged key alone would be signed with at once.
    await auth.api.getJwks();
    if ((await listKeys(pool)).some((key) => key.state === 'staged')) {
        throw new KeyRotationError('A key is already staged: activate it first');
    }
    return addKey(auth, STAGED);
}

/** Starts signing with the staged key. The old one stays published. */
export async function activateKey(pool: Pool): Promise<string> {
    const row = await db(pool)
        .updateTable('jwks')
        .set({ createdAt: new Date() })
        .where('createdAt', '=', STAGED)
        .returning('id')
        .executeTakeFirst();
    const id = row?.id;
    if (!id) throw new KeyRotationError('No key is staged');
    return id;
}

/** Removes the keys that no unexpired token can have been signed with. */
export async function retireKeys(pool: Pool, now = new Date()): Promise<string[]> {
    const keys = await listKeys(pool);
    const previous = keys.filter((key) => key.state === 'previous').map((key) => key.id);
    const signing = keys.find((key) => key.state === 'signing');
    if (!signing || previous.length === 0) throw new KeyRotationError('There is no old key to retire');

    const waitMs = signing.createdAt.getTime() + RETIRE_AFTER_MS - now.getTime();
    if (waitMs > 0) {
        throw new KeyRotationError(
            `Tokens signed with the old key may still be valid: retry in ${Math.ceil(waitMs / 1000)} s`,
        );
    }
    await db(pool).deleteFrom('jwks').where('id', 'in', previous).execute();
    return previous;
}

/** For a leaked key: signs with a new one and removes every other, ending all outstanding tokens. */
export async function replaceAllKeys(auth: Auth, pool: Pool): Promise<string> {
    const id = await addKey(auth, new Date());
    await db(pool).deleteFrom('jwks').where('id', '<>', id).execute();
    return id;
}
