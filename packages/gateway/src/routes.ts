import { AUTH_BASE_PATH, JWKS_PATH, PRODUCTS, type Product } from '@portl/auth-contract';
import type { LimitName } from './limits.ts';

/** For the load balancer. */
export const HEALTH_PATH = '/healthz';

/** Spec: "Adding a product". The upstream URL comes from `<PRODUCT>_URL`. */
export const ROUTE_PREFIXES: Record<Product, string> = {
    nexuspay: '/pay',
    blndr: '/blndr',
};

export interface ProductRoute {
    product: Product;
    path: string;
}

export function matchRoute(pathname: string): ProductRoute | undefined {
    for (const product of PRODUCTS) {
        const prefix = ROUTE_PREFIXES[product];
        if (pathname === prefix) return { product, path: '/' };
        if (pathname.startsWith(`${prefix}/`)) return { product, path: pathname.slice(prefix.length) };
    }
    return undefined;
}

export function isIdentityPath(pathname: string): boolean {
    return pathname === JWKS_PATH || pathname.startsWith(`${AUTH_BASE_PATH}/`);
}

/**
 * The spec limits sign-in, sign-up and token; other /auth routes have only identity's own limit.
 * Exact spellings are enough: identity answers 404 to any other case, encoding or slashes.
 */
export function identityLimit(pathname: string): LimitName | undefined {
    if (pathname === JWKS_PATH) return 'jwks';
    const route = pathname.slice(AUTH_BASE_PATH.length);
    const limited = route === '/token' || route.startsWith('/sign-in/') || route.startsWith('/sign-up/');
    return limited ? 'auth' : undefined;
}
