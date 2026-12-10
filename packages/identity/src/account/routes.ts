import { join, normalize } from 'node:path';
import { PRODUCTS } from '@portl/auth-contract';
import type { Context, MiddlewareHandler } from 'hono';
import { Hono } from 'hono';
import * as z from 'zod';
import type { Auth } from '../auth.ts';
import type { Config } from '../config.ts';
import { openedProducts, openProduct } from '../products.ts';
import { checkDestination } from './destination.ts';

export type AccountConfig = Pick<Config, 'baseUrl' | 'productOrigins' | 'accountWebDir' | 'google'>;

export const PRODUCT_NAMES = { topr: 'topr', blndr: 'Blndr' } as const;

const CSP = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
].join('; ');

const OpenBody = z.object({ product: z.string().max(64), return_to: z.string().max(4096) });

export function createAccountRoutes(auth: Auth, config: AccountConfig): Hono {
    const app = new Hono();
    const publicOrigin = new URL(config.baseUrl).origin;
    const origins = config.productOrigins;
    const assetsDir = join(config.accountWebDir, 'assets');

    const securityHeaders: MiddlewareHandler = async (c, next) => {
        await next();
        c.res.headers.set('content-security-policy', CSP);
        c.res.headers.set('x-frame-options', 'DENY');
        c.res.headers.set('x-content-type-options', 'nosniff');
        // Not no-referrer: that also blanks the Origin header the POSTs are checked by.
        c.res.headers.set('referrer-policy', 'same-origin');
        if (!c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store');
    };

    /** Spec: nothing happens on a GET, and a POST counts only from portl's own pages. */
    const sameOrigin: MiddlewareHandler = async (c, next) => {
        if (c.req.method === 'GET' || c.req.method === 'HEAD') return next();
        if (c.req.header('origin') !== publicOrigin) return c.json({ error: 'forbidden' }, 403);
        return next();
    };

    app.use(securityHeaders, sameOrigin);

    const getSession = (c: Context) => auth.api.getSession({ headers: c.req.raw.headers });
    const adapter = async () => (await auth.$context).adapter;
    const badDestination = (c: Context) => c.json({ error: 'bad_destination' }, 400);

    app.get('/api/products', (c) =>
        c.json({
            products: PRODUCTS.map((product) => ({
                product,
                name: PRODUCT_NAMES[product],
                origin: origins[product],
            })),
        }),
    );

    app.get('/api/destination', async (c) => {
        const dest = checkDestination(origins, c.req.query('product'), c.req.query('return_to'));
        if (!dest) return badDestination(c);
        const found = await getSession(c);
        const opened = found
            ? (await openedProducts(await adapter(), found.user.id)).includes(dest.product)
            : false;
        return c.json({
            product: dest.product,
            productName: PRODUCT_NAMES[dest.product],
            returnTo: dest.returnTo,
            user: found && { name: found.user.name, email: found.user.email },
            opened,
            google: config.google !== undefined,
        });
    });

    app.post('/api/open', async (c) => {
        const body = OpenBody.safeParse(await c.req.json().catch(() => undefined));
        const dest = body.success
            ? checkDestination(origins, body.data.product, body.data.return_to)
            : undefined;
        if (!dest) return badDestination(c);
        const found = await getSession(c);
        if (!found) return c.json({ error: 'signed_out' }, 401);
        await openProduct(await adapter(), found.user.id, dest.product);
        return c.json({ returnTo: dest.returnTo });
    });

    app.all('/api/*', (c) => c.json({ error: 'not_found' }, 404));

    app.get('/assets/*', async (c) => {
        // Vite names every asset by its content hash, so a file never changes under its name.
        const relative = normalize(c.req.path.slice('/account/assets/'.length));
        if (relative.startsWith('..') || relative.startsWith('/')) return c.notFound();
        const file = Bun.file(join(assetsDir, relative));
        if (!(await file.exists())) return c.notFound();
        return new Response(file, {
            headers: { 'cache-control': 'public, max-age=31536000, immutable' },
        });
    });

    // Every page is the same document; the app routes on the path.
    app.get('*', async (c) => {
        const index = Bun.file(join(config.accountWebDir, 'index.html'));
        if (!(await index.exists())) return c.text('The account pages are not built: bun run web:build', 503);
        return c.html(await index.text());
    });

    return app;
}
