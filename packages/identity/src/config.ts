import { fileURLToPath } from 'node:url';
import { AUTH_BASE_PATH, PRODUCTS, type Product } from '@portl/auth-contract';

export interface RelayConfig {
    brokers: string[];
    username: string;
    password: string;
    /** Tests only: a topic of their own. */
    topic?: string;
}

export interface GoogleConfig {
    /** The first is used for the web redirect; ID tokens issued to any of them are accepted. */
    clientIds: string[];
    clientSecret: string;
}

export interface Config {
    databaseUrl: string;
    secret: string;
    /** Versioned secrets, the current one first. Only set once `secret` has been rotated. */
    secrets?: { version: number; value: string }[];
    /** Absent when Google login is off. */
    google?: GoogleConfig;
    /** Public URL of identity, also the token issuer. */
    baseUrl: string;
    /** Where each product's web app is served. The only places the account pages send a browser back to. */
    productOrigins: Record<Product, string>;
    /** The built account pages (packages/account-web). */
    accountWebDir: string;
    /** Product origins are trusted too, without being listed here. */
    trustedOrigins: string[];
    port: number;
    rateLimit: boolean;
    /** Absent when no broker is set: events then stay in the outbox. */
    relay?: RelayConfig;
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
}

const list = (value = '') =>
    value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Spec: a product's web app is on HTTPS. Plain HTTP is allowed on this machine, for development. */
function productOrigin(env: Env, name: string): string {
    const url = URL.parse(required(env, name));
    const secure = url?.protocol === 'https:' || (url?.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));
    if (!url || !secure || url.href !== `${url.origin}/`) {
        throw new Error(`${name} must be an https origin, with no path`);
    }
    return url.origin;
}

/** `<version>:<secret>,...`, as Better Auth reads `BETTER_AUTH_SECRETS`. */
function loadSecrets(env: Env): Config['secrets'] {
    const entries = list(env.BETTER_AUTH_SECRETS);
    if (entries.length === 0) return undefined;
    const secrets = entries.map((entry) => {
        const [, version, value] = entry.match(/^(\d+):(.{32,})$/) ?? [];
        // The entry is not quoted: it is a secret.
        if (!version || !value) {
            throw new Error('BETTER_AUTH_SECRETS entries must be <version>:<at least 32 characters>');
        }
        return { version: Number(version), value };
    });
    if (new Set(secrets.map((secret) => secret.version)).size !== secrets.length) {
        throw new Error('BETTER_AUTH_SECRETS repeats a version');
    }
    return secrets;
}

function loadGoogleConfig(env: Env): GoogleConfig | undefined {
    if (!env.GOOGLE_CLIENT_ID && !env.GOOGLE_CLIENT_SECRET) return undefined;
    const clientIds = list(required(env, 'GOOGLE_CLIENT_ID'));
    if (clientIds.length === 0) throw new Error('GOOGLE_CLIENT_ID is not set');
    return { clientIds, clientSecret: required(env, 'GOOGLE_CLIENT_SECRET') };
}

function loadRelayConfig(env: Env): RelayConfig | undefined {
    const brokers = list(env.KAFKA_BROKERS);
    if (brokers.length === 0) return undefined;
    return {
        brokers,
        username: required(env, 'KAFKA_USERNAME'),
        password: required(env, 'KAFKA_PASSWORD'),
    };
}

export function loadConfig(env: Env = process.env): Config {
    const secret = required(env, 'BETTER_AUTH_SECRET');
    if (secret.length < 32) throw new Error('BETTER_AUTH_SECRET must be at least 32 characters');

    // The gateway compares `iss` byte for byte, so the value is checked rather than normalised.
    const baseUrl = required(env, 'BETTER_AUTH_URL');
    if (new URL(baseUrl).pathname !== AUTH_BASE_PATH || !baseUrl.endsWith(AUTH_BASE_PATH)) {
        throw new Error(`BETTER_AUTH_URL must end in ${AUTH_BASE_PATH}`);
    }

    const productOrigins = Object.fromEntries(
        PRODUCTS.map((product) => [product, productOrigin(env, `${product.toUpperCase()}_WEB_ORIGIN`)]),
    ) as Record<Product, string>;

    return {
        databaseUrl: required(env, 'DATABASE_URL'),
        secret,
        secrets: loadSecrets(env),
        google: loadGoogleConfig(env),
        baseUrl,
        productOrigins,
        accountWebDir:
            env.ACCOUNT_WEB_DIR || fileURLToPath(new URL('../../account-web/dist', import.meta.url)),
        trustedOrigins: list(env.TRUSTED_ORIGINS),
        port: Number(env.IDENTITY_PORT || 3001),
        rateLimit: true,
        relay: loadRelayConfig(env),
    };
}
