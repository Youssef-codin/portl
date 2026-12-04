import { PRODUCT_HEADERS } from '@portl/auth-contract';

const HOP_BY_HOP = [
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'proxy-connection',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
];
const GATEWAY_OWNED = new Set(Object.values(PRODUCT_HEADERS).map((name) => name.toLowerCase()));

// Some web frameworks take the path or host from these, which would get a request past the gateway's
// reserved-path block. `x-forwarded-*` is dropped as a whole.
export const URL_OVERRIDES = [
    'x-envoy-original-path',
    'x-host',
    'x-http-host-override',
    'x-invoke-path',
    'x-matched-path',
    'x-original-host',
    'x-original-path',
    'x-original-uri',
    'x-original-url',
    'x-override-url',
    'x-request-uri',
    'x-rewrite-url',
    'x-script-name',
];
// No longer set by the gateway, and still removed: a product that once read it would trust a client's value.
const RETIRED = ['x-access-token'];
const REPLACED = new Set([
    'host',
    'content-length',
    'expect',
    'forwarded',
    'x-real-ip',
    ...RETIRED,
    ...URL_OVERRIDES,
]);

function copyWithout(headers: Headers, drop: (name: string) => boolean): Headers {
    const named = (headers.get('connection') ?? '').split(',').map((name) => name.trim().toLowerCase());
    const hopByHop = new Set([...HOP_BY_HOP, ...named]);
    const copy = new Headers();
    // Headers iterates Set-Cookie once per value, so appending keeps them separate.
    for (const [name, value] of headers) {
        if (!hopByHop.has(name) && !drop(name)) copy.append(name, value);
    }
    return copy;
}

function isReplaced(name: string): boolean {
    // Some servers read `_` as `-`, which would make X_User_Id a second X-User-Id.
    const normalized = name.replaceAll('_', '-');
    return GATEWAY_OWNED.has(normalized) || REPLACED.has(normalized) || normalized.startsWith('x-forwarded-');
}

function forwardHeaders(incoming: Headers, requestId: string, drop: (name: string) => boolean): Headers {
    const headers = copyWithout(incoming, (name) => isReplaced(name) || drop(name));
    headers.set(PRODUCT_HEADERS.requestId, requestId);
    // Otherwise fetch asks for compression on the client's behalf.
    if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'identity');
    return headers;
}

export function identityRequestHeaders(
    incoming: Headers,
    requestId: string,
    clientIp: string | undefined,
): Headers {
    const headers = forwardHeaders(incoming, requestId, () => false);
    // Identity rate-limits on this, so it must be exactly one address that the client did not choose.
    if (clientIp) headers.set('x-forwarded-for', clientIp);
    return headers;
}

export function productRequestHeaders(
    incoming: Headers,
    requestId: string,
    user: { userId: string; emailVerified: boolean },
): Headers {
    // Spec: products never see sessions or access tokens. x-amz-* would collide with the signature.
    const headers = forwardHeaders(incoming, requestId, (name) => {
        return name === 'authorization' || name === 'cookie' || name.startsWith('x-amz-');
    });
    headers.set(PRODUCT_HEADERS.userId, user.userId);
    headers.set(PRODUCT_HEADERS.emailVerified, String(user.emailVerified));
    return headers;
}

export const identityResponseHeaders = (headers: Headers) => copyWithout(headers, () => false);

// Products never receive cookies, and one they set on the API's domain could replace the session.
export const productResponseHeaders = (headers: Headers) =>
    copyWithout(headers, (name) => name === 'set-cookie');
