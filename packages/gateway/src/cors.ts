import { AUTH_BASE_PATH, PRODUCTS, type Product } from '@portl/auth-contract';
import type { MiddlewareHandler } from 'hono';
import type { Env } from './context.ts';
import { matchRoute } from './routes.ts';

const TOKEN_PATH = `${AUTH_BASE_PATH}/token`;
const PREFLIGHT_MAX_AGE = '600';

/**
 * Spec: product pages call the API from their own origin. A product's origin may get a token and call that
 * product's prefix; any other origin, or any other path, gets no CORS headers.
 */
function allowedMethods(pathname: string, origin: string, webOrigins: Record<Product, string>) {
    if (pathname === TOKEN_PATH) {
        return PRODUCTS.some((product) => webOrigins[product] === origin) ? 'GET' : undefined;
    }
    const route = matchRoute(pathname);
    return route && webOrigins[route.product] === origin ? 'GET, POST, PUT, PATCH, DELETE' : undefined;
}

export function cors(webOrigins: Record<Product, string>): MiddlewareHandler<Env> {
    return async (c, next) => {
        const origin = c.req.header('origin');
        const methods = origin && allowedMethods(c.var.url.pathname, origin, webOrigins);

        const preflight = c.req.method === 'OPTIONS' && c.req.header('access-control-request-method');
        if (preflight && methods && origin) {
            return c.body(null, 204, {
                'access-control-allow-origin': origin,
                'access-control-allow-credentials': 'true',
                'access-control-allow-methods': methods,
                'access-control-allow-headers': 'authorization, content-type',
                'access-control-max-age': PREFLIGHT_MAX_AGE,
                vary: 'origin',
            });
        }

        await next();

        // Upstreams don't decide who may read their answers: the gateway does.
        for (const name of [...c.res.headers.keys()]) {
            if (name.startsWith('access-control-')) c.res.headers.delete(name);
        }
        c.res.headers.append('vary', 'origin');
        if (methods && origin) {
            c.res.headers.set('access-control-allow-origin', origin);
            c.res.headers.set('access-control-allow-credentials', 'true');
        }
    };
}
