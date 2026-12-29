import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';

/** topr's demo account. Its password is public: the sign-in page fills it in (account-web's demo.ts). */
export const DEMO_EMAIL = 'rich@example.com';

/**
 * All that a session of the demo account may do. The rest would let one visitor lock the others out, or
 * read their addresses from the list of sessions.
 */
const ALLOWED = new Set([
    '/get-session',
    '/token',
    '/open-product',
    '/sign-out',
    '/sign-in/email',
    '/sign-in/social',
    '/sign-up/email',
    '/callback/:id',
]);

export const demoAccount = () =>
    ({
        id: 'demo-account',
        hooks: {
            before: [
                {
                    matcher: ({ path }) => !path || !ALLOWED.has(path),
                    handler: createAuthMiddleware(async (ctx) => {
                        const session = await getSessionFromCtx(ctx);
                        if (session?.user.email !== DEMO_EMAIL) return;
                        throw new APIError('FORBIDDEN', { message: 'The demo account cannot be changed' });
                    }),
                },
            ],
        },
    }) satisfies BetterAuthPlugin;
