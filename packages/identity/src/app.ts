import { AUTH_BASE_PATH, JWKS_PATH } from '@portl/auth-contract';
import { Hono } from 'hono';
import type { Auth } from './auth.ts';
import { describeError } from './log.ts';

export function createApp(auth: Auth): Hono {
    const app = new Hono();

    app.get(JWKS_PATH, async (c) => c.json(await auth.api.getJwks()));
    app.on(['GET', 'POST'], `${AUTH_BASE_PATH}/*`, (c) => auth.handler(c.req.raw));

    app.onError((error, c) => {
        // Path only: query strings can carry tokens. Not c.req.path, which is percent-decoded and so can
        // hold a line break that starts a forged log line.
        const path = URL.parse(c.req.url)?.pathname ?? '-';
        console.error(`[identity] ${c.req.method} ${path} failed: ${describeError(error)}`);
        return c.json({ message: 'Internal Server Error' }, 500);
    });

    return app;
}
