import * as z from 'zod';

const DestinationSchema = z.object({
    product: z.enum(['topr', 'blndr']),
    productName: z.string(),
    returnTo: z.string(),
    user: z.object({ name: z.string(), email: z.string() }).nullable(),
    opened: z.boolean(),
    google: z.boolean(),
});
export type Destination = z.infer<typeof DestinationSchema>;
export type Product = Destination['product'];

const ProductsSchema = z.object({
    products: z.array(z.object({ product: z.enum(['topr', 'blndr']), name: z.string(), origin: z.string() })),
});
export type ProductLink = z.infer<typeof ProductsSchema>['products'][number];

const ReturnToSchema = z.object({ returnTo: z.string() });
const RedirectSchema = z.object({ url: z.url({ protocol: /^https?$/ }) });
const ErrorSchema = z.object({ code: z.string().optional() }).catch({});

export interface DestinationQuery {
    product?: string;
    return_to?: string;
}

/** Thrown for an answer the page has no message for. */
export class UnexpectedResponse extends Error {
    override name = 'UnexpectedResponse';
}

export type Outcome = { ok: true } | { ok: false; message: string };

export const MESSAGES = {
    wrongPassword: "That email and password don't match. Try again, or create an account.",
    invalidEmail: 'Enter a valid email address.',
    tooMany: 'Too many attempts. Wait a minute, then try again.',
    taken: "There's already a portl account for that email. Sign in instead.",
    shortPassword: 'Use at least 8 characters for your password.',
    longPassword: 'That password is too long.',
    google: "Signing in with Google didn't work. Try again, or use your email.",
};

function post(path: string, body: object): Promise<Response> {
    return fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body),
    });
}

async function parse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
    if (!response.ok) throw new UnexpectedResponse(`${response.url} answered ${response.status}`);
    return schema.parse(await response.json());
}

const errorCode = async (response: Response) =>
    ErrorSchema.parse(await response.json().catch(() => ({}))).code;

/** `undefined` when identity refuses the product or `return_to`. */
export async function loadDestination({ product = '', return_to = '' }: DestinationQuery) {
    const query = new URLSearchParams({ product, return_to });
    const response = await fetch(`/account/api/destination?${query}`, { credentials: 'same-origin' });
    if (response.status === 400) return undefined;
    return parse(response, DestinationSchema);
}

export async function loadProducts(): Promise<ProductLink[]> {
    return (await parse(await fetch('/account/api/products'), ProductsSchema)).products;
}

export async function signIn(email: string, password: string): Promise<Outcome> {
    const response = await post('/auth/sign-in/email', { email, password });
    if (response.ok) return { ok: true };
    if (response.status === 401) return { ok: false, message: MESSAGES.wrongPassword };
    if (response.status === 400) return { ok: false, message: MESSAGES.invalidEmail };
    if (response.status === 429) return { ok: false, message: MESSAGES.tooMany };
    throw new UnexpectedResponse(`sign-in answered ${response.status}`);
}

const SIGN_UP_MESSAGES: Record<string, string> = {
    USER_ALREADY_EXISTS: MESSAGES.taken,
    USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: MESSAGES.taken,
    PASSWORD_TOO_SHORT: MESSAGES.shortPassword,
    PASSWORD_TOO_LONG: MESSAGES.longPassword,
    INVALID_EMAIL: MESSAGES.invalidEmail,
};

export async function signUp(name: string, email: string, password: string): Promise<Outcome> {
    const response = await post('/auth/sign-up/email', { name, email, password });
    if (response.ok) return { ok: true };
    if (response.status === 429) return { ok: false, message: MESSAGES.tooMany };
    const message = SIGN_UP_MESSAGES[(await errorCode(response)) ?? ''];
    if (message) return { ok: false, message };
    throw new UnexpectedResponse(`sign-up answered ${response.status}`);
}

/** Opens the product for the signed-in user. Returns where identity says to go. */
export async function openProduct(dest: Destination): Promise<string> {
    const response = await post('/account/api/open', { product: dest.product, return_to: dest.returnTo });
    return (await parse(response, ReturnToSchema)).returnTo;
}

export async function signOut(): Promise<void> {
    const response = await post('/auth/sign-out', {});
    if (!response.ok) throw new UnexpectedResponse(`sign-out answered ${response.status}`);
}

export function accountHref(
    page: 'sign-in' | 'sign-up',
    dest: Destination,
    extra: Record<string, string> = {},
) {
    return `/account/${page}?${new URLSearchParams({ product: dest.product, return_to: dest.returnTo, ...extra })}`;
}

/** Returns Google's sign-in URL. Google sends the user back to the sign-in page, which offers "Continue". */
export async function startGoogle(dest: Destination): Promise<string> {
    const response = await post('/auth/sign-in/social', {
        provider: 'google',
        callbackURL: accountHref('sign-in', dest),
        errorCallbackURL: accountHref('sign-in', dest, { error: 'google' }),
    });
    return (await parse(response, RedirectSchema)).url;
}
