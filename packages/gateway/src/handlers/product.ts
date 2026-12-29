import { JWKS_PATH } from '@portl/auth-contract';
import type { Context } from 'hono';
import type { Config } from '../config.ts';
import type { Env } from '../context.ts';
import { TooManyRequestsError } from '../errors.ts';
import { productRequestHeaders, productResponseHeaders } from '../headers.ts';
import type { RateLimiter } from '../limits.ts';
import type { ProductRoute } from '../routes.ts';
import { createSigner } from '../sign.ts';
import { createKeyCache, createTokenChecker, type KeyCacheTiming } from '../tokens.ts';
import { readBody, send } from '../upstream.ts';

export function createProductHandler(
    config: Config,
    limiter: RateLimiter,
    timeoutMs: number,
    keys?: KeyCacheTiming,
) {
    const keyCache = createKeyCache(new URL(JWKS_PATH, config.identityUrl), keys);
    const checkToken = createTokenChecker(config.issuer, keyCache);
    const sign = createSigner(config.aws);

    return async (c: Context<Env>, route: ProductRoute): Promise<Response> => {
        c.set('product', route.product);

        const user = await checkToken(c.req.header('authorization'), route.product);
        c.set('userId', user.userId);

        const retryAfter = await limiter.consume(route.product, user.userId);
        if (retryAfter) throw new TooManyRequestsError(retryAfter);

        // `new URL(path, base)` would let `/pay//other.host` choose where the signed request goes.
        const target = new URL(config.upstreams[route.product]);
        target.pathname = route.path;
        target.search = c.var.url.search;
        const { method } = c.req;
        const headers = productRequestHeaders(c.req.raw.headers, c.var.requestId, user);
        const body = await readBody(c.req.raw);
        const signedUrl = await sign(method, target, headers, body);
        return send(signedUrl, { method, headers, body }, productResponseHeaders, timeoutMs);
    };
}
