import { PRODUCTS, type Product } from '@portl/auth-contract';

/** Spec: "Adding a product". The upstream URL comes from `<PRODUCT>_URL`. */
export const ROUTE_PREFIXES: Record<Product, string> = {
    nexuspay: '/pay',
    blndr: '/blndr',
};

export function matchRoute(pathname: string): { product: Product; path: string } | undefined {
    for (const product of PRODUCTS) {
        const prefix = ROUTE_PREFIXES[product];
        if (pathname === prefix) return { product, path: '/' };
        if (pathname.startsWith(`${prefix}/`)) return { product, path: pathname.slice(prefix.length) };
    }
    return undefined;
}
