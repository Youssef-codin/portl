import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHarness, type Harness } from './harness.ts';

let identity: Harness;

beforeAll(async () => {
    identity = await createHarness();
});
afterAll(() => identity.close());

function openProduct(headers: Record<string, string>, product: string) {
    return identity.call('/auth/open-product', { headers, body: { product } });
}

async function storedProducts(userId: string) {
    const { rows } = await identity.pool.query<{ product: string }>(
        'select product from "productAccess" where "userId" = $1 order by product',
        [userId],
    );
    return rows.map((row) => row.product);
}

describe('open-product', () => {
    test('answers with every opened product, in the contract order', async () => {
        const session = await identity.startSession('sign-up', 'order@example.com');

        expect(await (await openProduct(session.headers, 'blndr')).json()).toEqual({ products: ['blndr'] });
        expect(await (await openProduct(session.headers, 'nexuspay')).json()).toEqual({
            products: ['nexuspay', 'blndr'],
        });
    });

    test('records a product once when it is opened again', async () => {
        const session = await identity.startSession('sign-up', 'again@example.com');

        expect((await openProduct(session.headers, 'blndr')).status).toBe(200);
        const again = await openProduct(session.headers, 'blndr');
        expect(again.status).toBe(200);
        expect(await again.json()).toEqual({ products: ['blndr'] });
        expect(await storedProducts(session.userId)).toEqual(['blndr']);
    });

    test('records a product once under concurrent requests', async () => {
        const session = await identity.startSession('sign-up', 'race@example.com');
        const responses = await Promise.all(
            Array.from({ length: 5 }, () => openProduct(session.headers, 'blndr')),
        );

        expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200, 200]);
        expect(await storedProducts(session.userId)).toEqual(['blndr']);
    });

    test('only accepts known products from a signed-in user', async () => {
        const session = await identity.startSession('sign-up', 'unknown@example.com');

        expect((await openProduct(session.headers, 'admin')).status).toBe(400);
        expect((await openProduct({}, 'blndr')).status).toBe(401);
        expect(await storedProducts(session.userId)).toEqual([]);
    });

    test('fails when the row cannot be written', async () => {
        const session = await identity.startSession('sign-up', 'broken@example.com');
        const error = spyOn(console, 'error').mockImplementation(() => {});
        await identity.pool.query(
            'alter table "productAccess" add constraint broken check (false) not valid',
        );

        try {
            expect((await openProduct(session.headers, 'blndr')).status).toBe(500);
        } finally {
            await identity.pool.query('alter table "productAccess" drop constraint broken');
            error.mockRestore();
        }
        expect(await storedProducts(session.userId)).toEqual([]);
    });
});

describe('stored products', () => {
    test('that have since been removed from the contract are left out', async () => {
        const session = await identity.startSession('sign-up', 'retired@example.com');
        await identity.pool.query(
            `insert into "productAccess" (id, "userId", product) values ('retired-row', $1, 'retired')`,
            [session.userId],
        );

        const response = await openProduct(session.headers, 'blndr');
        expect(await response.json()).toEqual({ products: ['blndr'] });
    });

    test('are deleted with their user', async () => {
        const session = await identity.startSession('sign-up', 'gone@example.com');
        await openProduct(session.headers, 'blndr');

        await identity.pool.query('delete from "user" where id = $1', [session.userId]);
        expect(await storedProducts(session.userId)).toEqual([]);
    });
});
