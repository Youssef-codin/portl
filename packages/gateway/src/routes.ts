import { AUTH_BASE_PATH, JWKS_PATH, PRODUCTS, type Product } from '@portl/auth-contract';
import type { LimitName } from './limits.ts';

/** portl's account pages and their API, served by identity. */
export const ACCOUNT_PATH = '/account';
const ACCOUNT_ASSETS = `${ACCOUNT_PATH}/assets/`;

/** For the load balancer. */
export const HEALTH_PATH = '/healthz';

/** Spec: "Adding a product". The upstream URL comes from `<PRODUCT>_URL`. */
export const ROUTE_PREFIXES: Record<Product, string> = {
    topr: '/pay',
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
    return (
        pathname === JWKS_PATH ||
        pathname.startsWith(`${AUTH_BASE_PATH}/`) ||
        pathname === ACCOUNT_PATH ||
        pathname.startsWith(`${ACCOUNT_PATH}/`)
    );
}

/**
 * The spec limits sign-in, sign-up and token; other /auth routes have only identity's own limit. A page
 * load counts once: the scripts, styles and fonts it then loads are named by their hash and not limited.
 * Exact spellings are enough: identity answers 404 to any other case, encoding or slashes.
 */
export function identityLimit(pathname: string): LimitName | undefined {
    if (pathname === JWKS_PATH) return 'jwks';
    if (pathname === ACCOUNT_PATH || pathname.startsWith(`${ACCOUNT_PATH}/`)) {
        return pathname.startsWith(ACCOUNT_ASSETS) ? undefined : 'account';
    }
    const route = pathname.slice(AUTH_BASE_PATH.length);
    const limited = route === '/token' || route.startsWith('/sign-in/') || route.startsWith('/sign-up/');
    return limited ? 'auth' : undefined;
}
