import type { Context } from 'hono';
import type { Config } from '../config.ts';
import type { Env } from '../context.ts';
import { identityRequestHeaders, identityResponseHeaders } from '../headers.ts';
import { addressKey, type RateLimiter } from '../limits.ts';
import { identityLimit } from '../routes.ts';
import { readBody, send } from '../upstream.ts';
import { tooManyRequests } from './too-many-requests.ts';

export function createIdentityHandler(config: Config, limiter: RateLimiter, timeoutMs: number) {
    return async (c: Context<Env>): Promise<Response> => {
        const { url } = c.var;
        const limit = identityLimit(url.pathname);
        if (limit) {
            const retryAfter = await limiter.consume(limit, addressKey(c.var.clientIp ?? 'unknown'));
            if (retryAfter) return tooManyRequests(c, retryAfter);
        }

        // Assigning the parts keeps the host fixed, whatever the path looks like.
        const target = new URL(config.identityUrl);
        target.pathname = url.pathname;
        target.search = url.search;
        const headers = identityRequestHeaders(c.req.raw.headers, c.var.requestId, c.var.clientIp);
        const body = await readBody(c.req.raw);
        return send(target.href, { method: c.req.method, headers, body }, identityResponseHeaders, timeoutMs);
    };
}
