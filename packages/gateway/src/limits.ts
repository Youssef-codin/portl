import { isIP } from 'node:net';
import { PRODUCTS, type Product } from '@portl/auth-contract';
import { Redis } from 'ioredis';
import { RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';

export type LimitName = 'auth' | 'account' | 'jwks' | Product;

/** Spec: "Rate limits with two gateways". Requests per minute, per IP or per user id. */
export const LIMITS = {
    auth: 10,
    account: 60,
    jwks: 60,
    ...(Object.fromEntries(PRODUCTS.map((product) => [product, 120])) as Record<Product, number>),
} satisfies Record<LimitName, number>;

const WINDOW_SECONDS = 60;

export interface RateLimiter {
    /** Counts one request. Returns the seconds to wait if it is over the limit. */
    consume(limit: LimitName, key: string): Promise<number | undefined>;
}

/** An IPv6 client usually holds a whole /64, so one address each would be no limit at all. */
export function addressKey(address: string): string {
    const [bare = ''] = address.split('%');
    if (isIP(bare) !== 6) return address;
    // The URL parser writes any IPv6 address one way, with hex groups only.
    const [head = '', tail = ''] = new URL(`http://[${bare}]`).hostname.slice(1, -1).split('::');
    const left = head.split(':').filter(Boolean);
    const right = tail.split(':').filter(Boolean);
    const zeros = Array<string>(8 - left.length - right.length).fill('0');
    return `${[...left, ...zeros, ...right].slice(0, 4).join(':')}::/64`;
}

/** A connection that fails at once instead of holding requests while Redis is away. */
export function createRedis(url: string): Redis {
    const redis = new Redis(url, {
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
        // A command resent after reconnecting would count a request that was already let through.
        autoResendUnfulfilledCommands: false,
        commandTimeout: 200,
        // Drops a connection that has stopped answering, so later requests do not each wait for it.
        socketTimeout: 1000,
        connectTimeout: 2000,
        retryStrategy: (attempts) => Math.min(attempts * 200, 2000),
    });
    // Reconnecting emits one of these every few seconds; the limiter reports the outage once.
    redis.on('error', () => {});
    return redis;
}

export function createRateLimiter(redis: Redis, keyPrefix = 'portl:limit'): RateLimiter {
    const limiters = Object.fromEntries(
        Object.entries(LIMITS).map(([name, points]) => [
            name,
            new RateLimiterRedis({
                storeClient: redis,
                keyPrefix: `${keyPrefix}:${name}`,
                points,
                duration: WINDOW_SECONDS,
            }),
        ]),
    ) as Record<LimitName, RateLimiterRedis>;
    let failing = false;

    function report(error?: unknown) {
        const now = error !== undefined;
        if (now === failing) return;
        failing = now;
        const name = error instanceof Error ? error.name : typeof error;
        if (now) console.error(`[gateway] rate limits are off, Redis is unavailable (${name})`);
        else console.log('[gateway] rate limits are back on');
    }

    return {
        async consume(limit, key) {
            try {
                await limiters[limit].consume(key);
                report();
            } catch (error) {
                // Spec: if Redis goes down, keep serving without limits.
                if (error instanceof RateLimiterRes) {
                    report();
                    return Math.max(1, Math.ceil(error.msBeforeNext / 1000));
                }
                report(error);
            }
            return undefined;
        },
    };
}
