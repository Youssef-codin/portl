type Env = Record<string, string | undefined>;

const IDENTITY_PORT = '3001';

// Heroku gives every config var to the whole dyno. Each process is passed only the ones it needs, so that
// neither can use, or log, a key that belongs to the other.
const SHARED = ['PATH', 'HOME', 'NODE_ENV', 'BETTER_AUTH_URL', 'TOPR_WEB_ORIGIN', 'BLNDR_WEB_ORIGIN'];

export const GATEWAY_VARIABLES = [
    ...SHARED,
    'TOPR_URL',
    'BLNDR_URL',
    'AWS_REGION',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
];

export const IDENTITY_VARIABLES = [
    ...SHARED,
    'DATABASE_URL',
    'BETTER_AUTH_SECRET',
    'BETTER_AUTH_SECRETS',
    'TRUSTED_ORIGINS',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'EVENTS_TOPIC_ARN',
    'EVENTS_AWS_ACCESS_KEY_ID',
    'EVENTS_AWS_SECRET_ACCESS_KEY',
    'EVENTS_ENDPOINT',
];

function pick(env: Env, names: string[]): Env {
    const picked: Env = {};
    for (const name of names) {
        if (env[name] !== undefined) picked[name] = env[name];
    }
    return picked;
}

export function gatewayEnv(env: Env): Env {
    return {
        ...pick(env, GATEWAY_VARIABLES),
        GATEWAY_PORT: env.PORT,
        IDENTITY_URL: `http://127.0.0.1:${IDENTITY_PORT}`,
        // Heroku's router is the only way in, and writes the client's address last in X-Forwarded-For.
        TRUST_PROXY: 'true',
    };
}

export function identityEnv(env: Env): Env {
    return { ...pick(env, IDENTITY_VARIABLES), IDENTITY_PORT };
}
