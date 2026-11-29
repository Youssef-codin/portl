import { PRODUCTS, type Product } from '@portl/auth-contract';
import { type AuthContext, type BetterAuthPlugin, generateId } from 'better-auth';
import { createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import type { Pool } from 'pg';
import * as z from 'zod';

const MODEL = 'productAccess';

type Adapter = Pick<AuthContext['adapter'], 'findMany'>;

export async function openedProducts(adapter: Adapter, userId: string): Promise<Product[]> {
    const rows = await adapter.findMany<{ product: string }>({
        model: MODEL,
        where: [{ field: 'userId', value: userId }],
    });
    const opened = new Set(rows.map((row) => row.product));
    // Filtering by PRODUCTS fixes the order and drops products that have since been removed.
    return PRODUCTS.filter((product) => opened.has(product));
}

/** Records which products a user has opened, which becomes the token's `aud`. */
export const productAccess = (pool: Pool) =>
    ({
        id: 'product-access',
        schema: {
            [MODEL]: {
                modelName: MODEL,
                fields: {
                    userId: {
                        type: 'string',
                        required: true,
                        references: { model: 'user', field: 'id', onDelete: 'cascade' },
                    },
                    product: { type: 'string', required: true },
                },
                indexes: [{ fields: ['userId', 'product'], unique: true }],
            },
        },
        endpoints: {
            openProduct: createAuthEndpoint(
                '/open-product',
                {
                    method: 'POST',
                    body: z.object({ product: z.enum(PRODUCTS) }),
                    use: [sessionMiddleware],
                },
                async (ctx) => {
                    const userId = ctx.context.session.user.id;
                    // Not adapter.create: the adapter cannot skip a row that already exists.
                    await pool.query(
                        `insert into "${MODEL}" (id, "userId", product) values ($1, $2, $3)
                         on conflict ("userId", product) do nothing`,
                        [generateId(), userId, ctx.body.product],
                    );
                    const { adapter } = ctx.context;
                    return ctx.json({ products: await openedProducts(adapter, userId) });
                },
            ),
        },
    }) satisfies BetterAuthPlugin;
