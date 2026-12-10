import { loadWebOrigins, PRODUCTS, type Product } from '@portl/auth-contract';
import type { AwsCredentials } from './sign.ts';

export interface Config {
    port: number;
    /** Where the gateway reaches identity, which need not be its public URL. */
    identityUrl: string;
    /** The `iss` of access tokens: identity's public URL. */
    issuer: string;
    upstreams: Record<Product, string>;
    /** Where each product's web app is served: the only origins given CORS headers. */
    webOrigins: Record<Product, string>;
    /** Holds the rate-limit counters that all gateways share. */
    redisUrl: string;
    aws: AwsCredentials;
    /** A proxy is in front, so the client's address is the last X-Forwarded-For entry. */
    trustProxy: boolean;
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
}

function origin(env: Env, name: string): string {
    const url = new URL(required(env, name));
    // A path or query here would be silently dropped when the request path replaces it.
    const bare = url.pathname === '/' && !url.search && !url.username && !url.password;
    if (!bare || !['http:', 'https:'].includes(url.protocol)) {
        throw new Error(`${name} must be an http(s) URL without a path`);
    }
    return url.origin;
}

export function loadConfig(env: Env = process.env): Config {
    return {
        port: Number(env.GATEWAY_PORT || 3000),
        identityUrl: origin(env, 'IDENTITY_URL'),
        issuer: required(env, 'BETTER_AUTH_URL'),
        upstreams: Object.fromEntries(
            PRODUCTS.map((product) => [product, origin(env, `${product.toUpperCase()}_URL`)]),
        ) as Record<Product, string>,
        webOrigins: loadWebOrigins(env),
        redisUrl: required(env, 'REDIS_URL'),
        aws: {
            region: required(env, 'AWS_REGION'),
            accessKeyId: required(env, 'AWS_ACCESS_KEY_ID'),
            secretAccessKey: required(env, 'AWS_SECRET_ACCESS_KEY'),
            sessionToken: env.AWS_SESSION_TOKEN || undefined,
        },
        trustProxy: env.TRUST_PROXY === 'true',
    };
}
