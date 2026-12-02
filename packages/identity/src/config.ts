import { AUTH_BASE_PATH } from '@portl/auth-contract';

export interface RelayConfig {
    brokers: string[];
    username: string;
    password: string;
    /** Tests only: a topic of their own. */
    topic?: string;
}

export interface Config {
    databaseUrl: string;
    secret: string;
    /** Public URL of identity, also the token issuer. */
    baseUrl: string;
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

function loadRelayConfig(env: Env): RelayConfig | undefined {
    const brokers = (env.KAFKA_BROKERS ?? '')
        .split(',')
        .map((broker) => broker.trim())
        .filter(Boolean);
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

    return {
        databaseUrl: required(env, 'DATABASE_URL'),
        secret,
        baseUrl,
        trustedOrigins: (env.TRUSTED_ORIGINS ?? '')
            .split(',')
            .map((origin) => origin.trim())
            .filter(Boolean),
        port: Number(env.IDENTITY_PORT || 3001),
        rateLimit: true,
        relay: loadRelayConfig(env),
    };
}
