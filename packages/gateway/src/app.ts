import { isIP } from 'node:net';
import { AUTH_BASE_PATH, JWKS_PATH, PRODUCT_HEADERS, type Product } from '@portl/auth-contract';
import type { Server } from 'bun';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Config } from './config.ts';
import {
    identityRequestHeaders,
    identityResponseHeaders,
    productRequestHeaders,
    productResponseHeaders,
} from './headers.ts';
import { describeError, loggedPath } from './log.ts';
import { matchRoute } from './routes.ts';
import { createSigner } from './sign.ts';
import { createKeyCache, createTokenChecker, type KeyCacheTiming } from './tokens.ts';
import { send } from './upstream.ts';

/** The request limit of a Lambda function URL. */
export const MAX_BODY_BYTES = 6 * 1024 * 1024;

export interface AppOptions {
    upstreamTimeoutMs?: number;
    keys?: KeyCacheTiming;
}

type Env = {
    Bindings: Partial<Pick<Server<unknown>, 'requestIP'>>;
    Variables: { requestId: string; url: URL; clientIp?: string; product?: Product; userId?: string };
};

function clientAddress(c: Context<Env>, trustProxy: boolean): string | undefined {
    if (trustProxy) {
        // Only the last entry was written by our own proxy.
        const forwarded = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
        if (forwarded && isIP(forwarded)) return forwarded;
    }
    // IPv4 clients of a dual-stack socket look like IPv6, where identity limits by /64.
    return c.env.requestIP?.(c.req.raw)?.address.replace(/^::ffff:/, '');
}

const readBody = async (request: Request) =>
    request.method === 'GET' || request.method === 'HEAD' ? undefined : request.arrayBuffer();

export function createApp(config: Config, options: AppOptions = {}): Hono<Env> {
    const { upstreamTimeoutMs = 30_000 } = options;
    const checkToken = createTokenChecker(
        config.issuer,
        createKeyCache(new URL(JWKS_PATH, config.identityUrl), options.keys),
    );
    const sign = createSigner(config.aws);
    const app = new Hono<Env>();

    app.use(async (c, next) => {
        const started = performance.now();
        const requestId = crypto.randomUUID();
        c.set('requestId', requestId);
        // Before bodyLimit, which may replace the request object that requestIP needs.
        c.set('clientIp', clientAddress(c, config.trustProxy));

        // Routing, forwarding and logging all read this one parse, in which dot segments are resolved.
        // It fails on a malformed Host header.
        const url = URL.parse(c.req.url);
        if (url) {
            c.set('url', url);
            await next();
        } else {
            c.res = c.json({ message: 'Bad Request' }, 400);
        }

        c.res.headers.set(PRODUCT_HEADERS.requestId, requestId);
        const { product, userId } = c.var;
        console.log(
            `[gateway] ${requestId} ${c.req.method} ${url ? loggedPath(url.pathname) : '-'} ${c.res.status}` +
                ` ${Math.round(performance.now() - started)}ms` +
                (product ? ` product=${product}` : '') +
                (userId ? ` user=${userId}` : ''),
        );
    });

    app.use(
        bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ message: 'Payload Too Large' }, 413) }),
    );

    app.all('*', async (c) => {
        const { url } = c.var;
        const { method } = c.req;

        if (url.pathname === JWKS_PATH || url.pathname.startsWith(`${AUTH_BASE_PATH}/`)) {
            // Assigning the parts keeps the host fixed, whatever the path looks like.
            const target = new URL(config.identityUrl);
            target.pathname = url.pathname;
            target.search = url.search;
            const headers = identityRequestHeaders(c.req.raw.headers, c.var.requestId, c.var.clientIp);
            const body = await readBody(c.req.raw);
            return send(target.href, { method, headers, body }, identityResponseHeaders, upstreamTimeoutMs);
        }

        const route = matchRoute(url.pathname);
        if (!route) return c.json({ message: 'Not Found' }, 404);
        c.set('product', route.product);

        const check = await checkToken(c.req.header('authorization'), route.product);
        if (!check.ok) {
            if (check.status === 403) return c.json({ message: 'Forbidden' }, 403);
            if (check.status === 503) return c.json({ message: 'Service Unavailable' }, 503);
            return c.json({ message: 'Unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
        }
        c.set('userId', check.userId);

        // `new URL(path, base)` would let `/pay//other.host` choose where the signed request goes.
        const target = new URL(config.upstreams[route.product]);
        target.pathname = route.path;
        target.search = url.search;
        const headers = productRequestHeaders(c.req.raw.headers, c.var.requestId, check);
        const body = await readBody(c.req.raw);
        const signedUrl = await sign(method, target, headers, body);
        return send(signedUrl, { method, headers, body }, productResponseHeaders, upstreamTimeoutMs);
    });

    app.onError((error, c) => {
        console.error(`[gateway] ${c.var.requestId} failed: ${describeError(error)}`);
        return c.json({ message: 'Internal Server Error' }, 500);
    });

    return app;
}
