export const PRODUCT_HEADERS = {
    userId: 'X-User-Id',
    emailVerified: 'X-Email-Verified',
    requestId: 'X-Request-Id',
    /** The bare JWT. Not `Authorization`, which carries the gateway's AWS signature. */
    accessToken: 'X-Access-Token',
} as const;
