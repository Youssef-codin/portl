import { PRODUCTS, type Product } from '@portl/auth-contract';
import type { AuthContext, BetterAuthPlugin } from 'better-auth';
import { createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import * as z from 'zod';

const MODEL = 'productAccess';

type Adapter = Pick<AuthContext['adapter'], 'findMany'>;
type WritingAdapter = Pick<AuthContext['adapter'], 'findMany' | 'create'>;

export async function openedProducts(adapter: Adapter, userId: string): Promise<Product[]> {
    const rows = await adapter.findMany<{ product: string }>({
        model: MODEL,
        where: [{ field: 'userId', value: userId }],
    });
    const opened = new Set(rows.map((row) => row.product));
    // Filtering by PRODUCTS fixes the order and drops products that have since been removed.
    return PRODUCTS.filter((product) => opened.has(product));
}

/** Adds `product` to the user's products, if it is not there yet, and returns them all. */
export async function openProduct(adapter: WritingAdapter, userId: string, product: Product) {
    const isOpen = async () => (await openedProducts(adapter, userId)).includes(product);
    if (!(await isOpen())) {
        try {
            await adapter.create({ model: MODEL, data: { userId, product } });
        } catch (error) {
            // Losing a race to the unique index is fine: the product is open. Anything else is a real failure.
            if (!(await isOpen())) throw error;
        }
    }
    return openedProducts(adapter, userId);
}

/** Records which products a user has opened, which becomes the token's `aud`. */
export const productAccess = () =>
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
                    const products = await openProduct(ctx.context.adapter, userId, ctx.body.product);
                    return ctx.json({ products });
                },
            ),
        },
    }) satisfies BetterAuthPlugin;
