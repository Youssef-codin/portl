import { ACCESS_TOKEN_ALGORITHM, type Product } from '@portl/auth-contract';
import {
    createLocalJWKSet,
    errors,
    type JSONWebKeySet,
    type JWTPayload,
    type JWTVerifyGetKey,
    jwtVerify,
} from 'jose';
import { ForbiddenError, HttpError, ServiceUnavailableError, UnauthorizedError } from './errors.ts';
import { describeError } from './log.ts';

export interface KeyCacheTiming {
    maxAgeMs?: number;
    cooldownMs?: number;
}

// Not jose's createRemoteJWKSet: once its cache expires, every request fails while identity is
// unreachable. Here the last good keys stay in use.
export function createKeyCache(
    url: URL,
    { maxAgeMs = 10 * 60_000, cooldownMs = 30_000 }: KeyCacheTiming = {},
): JWTVerifyGetKey {
    let keys: ReturnType<typeof createLocalJWKSet> | undefined;
    let fetchedAt = 0;
    let attemptedAt = 0;
    let pending: Promise<void> | undefined;

    async function load() {
        attemptedAt = Date.now();
        const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`status ${response.status}`);
        const set = (await response.json()) as JSONWebKeySet;
        if (!set.keys?.length) throw new Error('no keys');
        keys = createLocalJWKSet(set);
        fetchedAt = Date.now();
    }

    function refresh() {
        pending ??= load()
            .catch((error) => console.error(`[gateway] fetching signing keys: ${describeError(error)}`))
            .finally(() => {
                pending = undefined;
            });
        return pending;
    }

    const coolingDown = () => Date.now() - attemptedAt < cooldownMs;

    return async (header, token) => {
        if (!keys) await refresh();
        else if (Date.now() - fetchedAt >= maxAgeMs && !coolingDown()) void refresh();
        if (!keys) throw new ServiceUnavailableError();

        try {
            return await keys(header, token);
        } catch (error) {
            // An unknown `kid` may be a newly rotated key. The cooldown stops made-up ids from
            // turning into a stream of requests to identity.
            if (!(error instanceof errors.JWKSNoMatchingKey) || (!pending && coolingDown())) throw error;
            await refresh();
            return keys(header, token);
        }
    };
}

export interface TokenUser {
    userId: string;
    emailVerified: boolean;
}

export function createTokenChecker(issuer: string, keys: JWTVerifyGetKey) {
    async function verify(token: string): Promise<JWTPayload> {
        try {
            // `audience` is not passed to jose, which checks it before expiry: an expired token
            // for another product would get 403 and the app would never refresh it.
            const { payload } = await jwtVerify(token, keys, {
                issuer,
                algorithms: [ACCESS_TOKEN_ALGORITHM],
                requiredClaims: ['sub', 'exp'],
            });
            return payload;
        } catch (error) {
            // The key cache's own error, when there are no keys to check with.
            if (error instanceof HttpError) throw error;
            throw new UnauthorizedError();
        }
    }

    /** Throws unless the token is valid and names `product`. */
    return async (authorization: string | undefined, product: Product): Promise<TokenUser> => {
        const token = authorization?.match(/^Bearer +([^ ]+)$/i)?.[1];
        if (!token) throw new UnauthorizedError();

        const payload = await verify(token);
        const { sub: userId, aud, email_verified: emailVerified } = payload;
        if (!userId || typeof emailVerified !== 'boolean') throw new UnauthorizedError();

        const audience = Array.isArray(aud) ? aud : [aud];
        if (!audience.includes(product)) throw new ForbiddenError();

        return { userId, emailVerified };
    };
}
