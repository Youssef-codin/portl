import { AUTH_BASE_PATH, JWKS_PATH, PRODUCTS, type Product } from '@portl/auth-contract';

/** Spec: "Adding a product". The upstream URL comes from `<PRODUCT>_URL`. */
export const ROUTE_PREFIXES: Record<Product, string> = {
    nexuspay: '/pay',
    blndr: '/blndr',
};

export interface ProductRoute {
    product: Product;
    path: string;
}

export const isIdentityPath = (pathname: string) =>
    pathname === JWKS_PATH || pathname.startsWith(`${AUTH_BASE_PATH}/`);

export function matchRoute(pathname: string): ProductRoute | undefined {
    for (const product of PRODUCTS) {
        const prefix = ROUTE_PREFIXES[product];
        if (pathname === prefix) return { product, path: '/' };
        if (pathname.startsWith(`${prefix}/`)) return { product, path: pathname.slice(prefix.length) };
    }
    return undefined;
}
