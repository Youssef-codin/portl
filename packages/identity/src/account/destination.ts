import { PRODUCTS, type Product } from '@portl/auth-contract';

export interface Destination {
    product: Product;
    /** Normalised: the URL the browser is sent to, never the string it arrived as. */
    returnTo: string;
}

const isProduct = (value: string): value is Product => (PRODUCTS as readonly string[]).includes(value);

/**
 * Spec: `return_to` must be on the registered origin of the product named in `product`, so that signing in
 * is never an open redirect. Anything else is refused, with no partial match.
 */
export function checkDestination(
    origins: Record<Product, string>,
    product: string | undefined,
    returnTo: string | undefined,
): Destination | undefined {
    if (!product || !returnTo || !isProduct(product)) return undefined;
    // Parsed the way the browser will parse it, so `https://good@evil`, `\\evil` and the like resolve to
    // the host they really name before the comparison.
    const url = URL.parse(returnTo);
    if (!url || url.origin !== origins[product] || url.username || url.password) return undefined;
    return { product, returnTo: url.href };
}
