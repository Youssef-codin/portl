import { PRODUCTS, type Product } from './claims.ts';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The variable that holds where a product's web app is served, read by identity and the gateway. */
export const webOriginVariable = (product: Product) => `${product.toUpperCase()}_WEB_ORIGIN`;

/**
 * Spec: a product's web app is on HTTPS, on a subdomain of the API's domain. Plain HTTP is allowed on this
 * machine, for development. Returns the origin as browsers write it.
 */
export function parseWebOrigin(value: string, name: string): string {
    const url = URL.parse(value);
    const secure = url?.protocol === 'https:' || (url?.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));
    if (!url || !secure || url.href !== `${url.origin}/`) {
        throw new Error(`${name} must be an https origin, with no path`);
    }
    return url.origin;
}

export function loadWebOrigins(env: Record<string, string | undefined>): Record<Product, string> {
    return Object.fromEntries(
        PRODUCTS.map((product) => {
            const name = webOriginVariable(product);
            const value = env[name];
            if (!value) throw new Error(`${name} is not set`);
            return [product, parseWebOrigin(value, name)];
        }),
    ) as Record<Product, string>;
}
