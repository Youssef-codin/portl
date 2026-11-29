import {
    ACCESS_TOKEN_ALGORITHM,
    ACCESS_TOKEN_TTL_SECONDS,
    type AccessTokenClaims,
    AUTH_BASE_PATH,
} from '@portl/auth-contract';
import { betterAuth, generateId } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { bearer, jwt } from 'better-auth/plugins';
import type { Pool } from 'pg';
import type { Config } from './config.ts';
import { logLibraryMessage } from './log.ts';
import { openedProducts, productAccess } from './products.ts';

const DAY_SECONDS = 24 * 60 * 60;

export function createAuth(config: Config, pool: Pool) {
    const auth = betterAuth({
        baseURL: config.baseUrl,
        basePath: AUTH_BASE_PATH,
        secret: config.secret,
        database: pool,
        trustedOrigins: config.trustedOrigins,
        telemetry: { enabled: false },
        logger: { level: 'warn', log: logLibraryMessage },
        // Without this the router prints unexpected errors whole; see log.ts.
        onAPIError: { throw: true },
        // On by default only when NODE_ENV=production, which is too easy to miss.
        rateLimit: { enabled: config.rateLimit },
        // JWKS is served at the root instead (see app.ts).
        disabledPaths: ['/jwks'],
        emailAndPassword: { enabled: true },
        session: {
            expiresIn: 7 * DAY_SECONDS,
            updateAge: DAY_SECONDS,
            // A cached session would keep issuing tokens after logout.
            cookieCache: { enabled: false },
        },
        advanced: {
            // Defaults to skipped under NODE_ENV=test, which would leave tests checking nothing.
            disableOriginCheck: false,
            database: {
                generateId: ({ model, size }) =>
                    model === 'user' ? `usr_${generateId(size)}` : generateId(size),
            },
        },
        plugins: [
            productAccess(pool),
            // Mobile keeps the session token in Keychain/Keystore and sends it as a bearer token.
            bearer(),
            jwt({
                jwks: { keyPairConfig: { alg: ACCESS_TOKEN_ALGORITHM, crv: 'Ed25519' } },
                // Tokens come from /token only, not as a side effect of /get-session.
                disableSettingJwtHeader: true,
                jwt: {
                    issuer: config.baseUrl,
                    expirationTime: `${ACCESS_TOKEN_TTL_SECONDS}s`,
                    // The default payload is the whole user row.
                    definePayload: async ({
                        user,
                    }): Promise<Pick<AccessTokenClaims, 'aud' | 'email_verified'>> => ({
                        aud: await openedProducts((await auth.$context).adapter, user.id),
                        email_verified: user.emailVerified,
                    }),
                },
            }),
        ],
    });
    return auth;
}

export type Auth = ReturnType<typeof createAuth>;

export async function migrate(auth: Auth): Promise<void> {
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
}
