import { JWKS_PATH } from '@portl/auth-contract';
import type { Context } from 'hono';
import type { Config } from '../config.ts';
import type { Env } from '../context.ts';
import { productRequestHeaders, productResponseHeaders } from '../headers.ts';
import type { RateLimiter } from '../limits.ts';
import type { ProductRoute } from '../routes.ts';
import { createSigner } from '../sign.ts';
import { createKeyCache, createTokenChecker, type KeyCacheTiming } from '../tokens.ts';
import { readBody, send } from '../upstream.ts';
import { tooManyRequests } from './too-many-requests.ts';

function refuse(c: Context<Env>, status: 401 | 403 | 503) {
    if (status === 403) return c.json({ message: 'Forbidden' }, 403);
    if (status === 503) return c.json({ message: 'Service Unavailable' }, 503);
    return c.json({ message: 'Unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
}

export function createProductHandler(
    config: Config,
    limiter: RateLimiter,
    timeoutMs: number,
    keys?: KeyCacheTiming,
) {
    const checkToken = createTokenChecker(
        config.issuer,
        createKeyCache(new URL(JWKS_PATH, config.identityUrl), keys),
    );
    const sign = createSigner(config.aws);

    return async (c: Context<Env>, route: ProductRoute): Promise<Response> => {
        c.set('product', route.product);

        const check = await checkToken(c.req.header('authorization'), route.product);
        if (!check.ok) return refuse(c, check.status);
        c.set('userId', check.userId);

        const retryAfter = await limiter.consume(route.product, check.userId);
        if (retryAfter) return tooManyRequests(c, retryAfter);

        // `new URL(path, base)` would let `/pay//other.host` choose where the signed request goes.
        const target = new URL(config.upstreams[route.product]);
        target.pathname = route.path;
        target.search = c.var.url.search;
        const { method } = c.req;
        const headers = productRequestHeaders(c.req.raw.headers, c.var.requestId, check);
        const body = await readBody(c.req.raw);
        const signedUrl = await sign(method, target, headers, body);
        return send(signedUrl, { method, headers, body }, productResponseHeaders, timeoutMs);
    };
}
