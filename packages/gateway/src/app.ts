import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Config } from './config.ts';
import { type Env, requestContext } from './context.ts';
import { cors } from './cors.ts';
import { HttpError, NotFoundError } from './errors.ts';
import { createIdentityHandler } from './handlers/identity.ts';
import { createProductHandler } from './handlers/product.ts';
import type { RateLimiter } from './limits.ts';
import { describeError } from './log.ts';
import { HEALTH_PATH, isIdentityPath, matchRoute } from './routes.ts';
import type { KeyCacheTiming } from './tokens.ts';

/** The request limit of a Lambda function URL. */
export const MAX_BODY_BYTES = 6 * 1024 * 1024;

export interface AppOptions {
    upstreamTimeoutMs?: number;
    keys?: KeyCacheTiming;
}

export function createApp(config: Config, limiter: RateLimiter, options: AppOptions = {}): Hono<Env> {
    const { upstreamTimeoutMs = 30_000 } = options;
    const forwardToIdentity = createIdentityHandler(config, limiter, upstreamTimeoutMs);
    const forwardToProduct = createProductHandler(config, limiter, upstreamTimeoutMs, options.keys);
    const app = new Hono<Env>();

    // Ahead of the logging middleware, so health checks leave no lines.
    app.get(HEALTH_PATH, (c) => c.text('ok'));

    app.use(requestContext(config.trustProxy));
    app.use(cors(config.webOrigins));
    app.use(
        bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ message: 'Payload Too Large' }, 413) }),
    );

    // Not Hono's path routes: those match its own parse of the path, not the one that is forwarded.
    app.all('*', async (c) => {
        const { pathname } = c.var.url;
        if (isIdentityPath(pathname)) return forwardToIdentity(c);
        const route = matchRoute(pathname);
        if (!route) throw new NotFoundError();
        return forwardToProduct(c, route);
    });

    app.onError((error, c) => {
        if (error instanceof HttpError) {
            return c.json({ message: error.message }, error.status, error.headers);
        }
        console.error(`[gateway] ${c.var.requestId} failed: ${describeError(error)}`);
        return c.json({ message: 'Internal Server Error' }, 500);
    });

    return app;
}
