import type { MiddlewareHandler } from 'hono';
import type { Env } from './context.ts';

/** Heroku's router serves plain HTTP too, and leaves the redirect to the app. */
export function requireHttps(trustProxy: boolean, issuer: string): MiddlewareHandler<Env> {
    const publicOrigin = new URL(issuer).origin;
    return async (c, next) => {
        const protocol = c.req.header('x-forwarded-proto')?.split(',').at(-1)?.trim();
        if (!trustProxy || protocol !== 'http') return next();

        // Not the request's own Host, which the client chooses.
        const { pathname, search } = c.var.url;
        return c.redirect(`${publicOrigin}${pathname}${search}`, 308);
    };
}
