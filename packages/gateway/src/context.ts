import { isIP } from 'node:net';
import { PRODUCT_HEADERS, type Product } from '@portl/auth-contract';
import type { Server } from 'bun';
import type { Context, MiddlewareHandler } from 'hono';
import { loggedPath } from './log.ts';

export type Env = {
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

/** Sets the request id, client address and parsed URL, and writes the request's log line. */
export function requestContext(trustProxy: boolean): MiddlewareHandler<Env> {
    return async (c, next) => {
        const started = performance.now();
        const requestId = crypto.randomUUID();
        c.set('requestId', requestId);
        // Before bodyLimit, which may replace the request object that requestIP needs.
        c.set('clientIp', clientAddress(c, trustProxy));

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
    };
}
