import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config.ts';

const env = {
    IDENTITY_URL: 'http://localhost:3001',
    BETTER_AUTH_URL: 'https://api.example.com/auth',
    NEXUSPAY_URL: 'https://abc.lambda-url.eu-central-1.on.aws/',
    BLNDR_URL: 'https://def.lambda-url.eu-central-1.on.aws',
    REDIS_URL: 'redis://localhost:6379',
    AWS_REGION: 'eu-central-1',
    AWS_ACCESS_KEY_ID: 'id',
    AWS_SECRET_ACCESS_KEY: 'secret',
};

describe('config', () => {
    test('reads the environment', () => {
        const config = loadConfig(env);
        expect(config.upstreams).toEqual({
            nexuspay: 'https://abc.lambda-url.eu-central-1.on.aws',
            blndr: 'https://def.lambda-url.eu-central-1.on.aws',
        });
        expect(config.issuer).toBe('https://api.example.com/auth');
        expect(config.trustProxy).toBe(false);
        expect(config.port).toBe(3000);
        expect(loadConfig({ ...env, TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    });

    test('names a missing variable', () => {
        for (const name of Object.keys(env)) {
            expect(() => loadConfig({ ...env, [name]: '' })).toThrow(`${name} is not set`);
        }
    });

    test('refuses a URL whose path would be lost', () => {
        for (const url of ['https://host/stage', 'https://host?x=1', 'ftp://host']) {
            expect(() => loadConfig({ ...env, BLNDR_URL: url })).toThrow('BLNDR_URL');
        }
    });
});
