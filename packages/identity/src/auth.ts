import {
    ACCESS_TOKEN_ALGORITHM,
    ACCESS_TOKEN_TTL_SECONDS,
    type AccessTokenClaims,
    AUTH_BASE_PATH,
} from '@portl/auth-contract';
import { betterAuth, generateId } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { jwt } from 'better-auth/plugins';
import type { Pool } from 'pg';
import type { Config } from './config.ts';
import { demoAccount } from './demo.ts';
import { logLibraryMessage } from './log.ts';
import { migrateOutbox } from './outbox.ts';
import { openedProducts, productAccess } from './products.ts';

const DAY_SECONDS = 24 * 60 * 60;

export const SIGNING_KEY_OPTIONS = {
    jwks: { keyPairConfig: { alg: ACCESS_TOKEN_ALGORITHM, crv: 'Ed25519' } },
} as const;

// No Google API is ever called, so its tokens are not worth the risk of holding.
const NO_PROVIDER_TOKENS = { accessToken: null, refreshToken: null, idToken: null };
const dropProviderTokens = async () => ({ data: NO_PROVIDER_TOKENS });

/** `onUserChange` runs after a user has been created or updated, once that has committed. */
export function createAuth(config: Config, pool: Pool, onUserChange: () => void = () => {}) {
    const userChanged = async () => onUserChange();
    const auth = betterAuth({
        baseURL: config.baseUrl,
        basePath: AUTH_BASE_PATH,
        secret: config.secret,
        secrets: config.secrets,
        database: pool,
        trustedOrigins: [...config.trustedOrigins, ...Object.values(config.productOrigins)],
        telemetry: { enabled: false },
        logger: { level: 'warn', log: logLibraryMessage },
        // Without this the router prints unexpected errors whole; see log.ts.
        onAPIError: { throw: true },
        // On by default only when NODE_ENV=production, which is too easy to miss.
        rateLimit: { enabled: config.rateLimit },
        // JWKS is served at the root instead (see app.ts). The others need the provider tokens not kept.
        disabledPaths: ['/jwks', '/get-access-token', '/refresh-token', '/account-info'],
        socialProviders: config.google && {
            google: { clientId: config.google.clientIds, clientSecret: config.google.clientSecret },
        },
        // The default, pinned because it is what stops whoever signed up first with someone else's address
        // from sharing that person's later Google sign-in.
        account: { accountLinking: { requireLocalEmailVerified: true } },
        emailAndPassword: { enabled: true },
        // The events themselves are written by database triggers (outbox.ts).
        databaseHooks: {
            user: { create: { after: userChanged }, update: { after: userChanged } },
            account: { create: { before: dropProviderTokens }, update: { before: dropProviderTokens } },
        },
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
            productAccess(),
            demoAccount(),
            jwt({
                ...SIGNING_KEY_OPTIONS,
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

export async function migrate(auth: Auth, pool: Pool): Promise<void> {
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
    await migrateOutbox(pool);
}
