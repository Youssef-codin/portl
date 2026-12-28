import { isIP } from 'node:net';
import { PRODUCTS, type Product } from '@portl/auth-contract';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';

export type LimitName = 'auth' | 'account' | 'jwks' | Product;

/** Spec: "Rate limits". Requests per minute, per IP or per user id. */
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

/**
 * Counters live in this process, so a second gateway would give each client up to double the limit.
 * The limiter drops a key when its window ends, so memory holds one minute of clients at most.
 */
export function createRateLimiter(): RateLimiter {
    const limiters = Object.fromEntries(
        Object.entries(LIMITS).map(([name, points]) => [
            name,
            new RateLimiterMemory({ points, duration: WINDOW_SECONDS }),
        ]),
    ) as Record<LimitName, RateLimiterMemory>;

    return {
        async consume(limit, key) {
            try {
                await limiters[limit].consume(key);
                return undefined;
            } catch (error) {
                if (!(error instanceof RateLimiterRes)) throw error;
                return Math.max(1, Math.ceil(error.msBeforeNext / 1000));
            }
        },
    };
}
