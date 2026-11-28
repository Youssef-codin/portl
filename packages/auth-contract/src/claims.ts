/** Adding a product here gives it an audience value (spec: "Adding a product"). */
export const PRODUCTS = ['nexuspay', 'blndr'] as const;
export type Product = (typeof PRODUCTS)[number];

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const ACCESS_TOKEN_ALGORITHM = 'EdDSA';

export const AUTH_BASE_PATH = '/auth';
export const JWKS_PATH = '/.well-known/jwks.json';

export interface AccessTokenClaims {
    /** Identity's public URL, including `AUTH_BASE_PATH`. */
    iss: string;
    sub: string;
    /** The products the user has opened. May be empty. */
    aud: Product[];
    email_verified: boolean;
    iat: number;
    exp: number;
}
