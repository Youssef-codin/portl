import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config.ts';

const env = {
    DATABASE_URL: 'postgres://localhost/portl',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    BETTER_AUTH_URL: 'https://api.example.com/auth',
    TOPR_WEB_ORIGIN: 'https://topr.example.com',
    BLNDR_WEB_ORIGIN: 'https://blndr.example.com',
};

describe('loadConfig', () => {
    test('reads the environment', () => {
        const config = loadConfig({ ...env, TRUSTED_ORIGINS: 'https://a.example, https://b.example' });
        expect(config.baseUrl).toBe('https://api.example.com/auth');
        expect(config.trustedOrigins).toEqual(['https://a.example', 'https://b.example']);
        expect(config.port).toBe(3001);
        expect(config.rateLimit).toBe(true);
    });

    test.each([
        'DATABASE_URL',
        'BETTER_AUTH_SECRET',
        'BETTER_AUTH_URL',
        'TOPR_WEB_ORIGIN',
        'BLNDR_WEB_ORIGIN',
    ])('requires %s', (name) => {
        expect(() => loadConfig({ ...env, [name]: '' })).toThrow(name);
    });

    test('refuses a short secret', () => {
        expect(() => loadConfig({ ...env, BETTER_AUTH_SECRET: 'short' })).toThrow('32');
    });

    test.each([
        'https://api.example.com',
        'https://api.example.com/auth/',
        'https://api.example.com/api/auth',
    ])('refuses the issuer %s', (url) => {
        expect(() => loadConfig({ ...env, BETTER_AUTH_URL: url })).toThrow('/auth');
    });

    test("reads each product's web origin", () => {
        const config = loadConfig({ ...env, TOPR_WEB_ORIGIN: 'https://Topr.Example.com:443' });
        expect(config.productOrigins).toEqual({
            topr: 'https://topr.example.com',
            blndr: 'https://blndr.example.com',
        });
    });

    test.each(['http://localhost:5173', 'http://127.0.0.1:5173', 'http://[::1]:5173'])(
        'allows the local HTTP origin %s',
        (origin) => {
            expect(loadConfig({ ...env, TOPR_WEB_ORIGIN: origin }).productOrigins.topr).toBe(origin);
        },
    );

    test.each([
        'http://topr.example.com',
        'https://topr.example.com/app',
        'https://topr.example.com/?x=1',
        'https://user@topr.example.com',
        'topr.example.com',
    ])('refuses the product origin %s', (origin) => {
        expect(() => loadConfig({ ...env, TOPR_WEB_ORIGIN: origin })).toThrow('TOPR_WEB_ORIGIN');
    });

    test('publishes no events without a broker', () => {
        expect(loadConfig(env).relay).toBeUndefined();
    });

    test('reads the broker login', () => {
        const config = loadConfig({
            ...env,
            KAFKA_BROKERS: 'redpanda:9092, other:9092',
            KAFKA_USERNAME: 'identity',
            KAFKA_PASSWORD: 'secret',
        });
        expect(config.relay).toEqual({
            brokers: ['redpanda:9092', 'other:9092'],
            username: 'identity',
            password: 'secret',
        });
    });

    test.each(['KAFKA_USERNAME', 'KAFKA_PASSWORD'])('requires %s with a broker', (name) => {
        const kafka = { KAFKA_BROKERS: 'redpanda:9092', KAFKA_USERNAME: 'identity', KAFKA_PASSWORD: 'x' };
        expect(() => loadConfig({ ...env, ...kafka, [name]: '' })).toThrow(name);
    });
});

describe('Google login and rotated secrets', () => {
    test('are off unless set', () => {
        const config = loadConfig({ ...env, GOOGLE_CLIENT_ID: '', BETTER_AUTH_SECRETS: '' });
        expect(config.google).toBeUndefined();
        expect(config.secrets).toBeUndefined();
    });

    test('are read, the current secret first', () => {
        const [old, next] = ['a'.repeat(32), 'b'.repeat(32)];
        const config = loadConfig({
            ...env,
            GOOGLE_CLIENT_ID: 'web, ios',
            GOOGLE_CLIENT_SECRET: 'secret',
            BETTER_AUTH_SECRETS: `2:${next},1:${old}`,
        });
        expect(config.google).toEqual({ clientIds: ['web', 'ios'], clientSecret: 'secret' });
        expect(config.secrets).toEqual([
            { version: 2, value: next },
            { version: 1, value: old },
        ]);
    });

    test.each(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'])('need both, missing %s', (name) => {
        const both = { ...env, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' };
        expect(() => loadConfig({ ...both, [name]: '' })).toThrow(name);
    });

    test.each(['short:x', '1:too-short', 'x'.repeat(40), `1:${'a'.repeat(32)},1:${'b'.repeat(32)}`])(
        'refuse a malformed BETTER_AUTH_SECRETS without quoting it',
        (value) => {
            const load = () => loadConfig({ ...env, BETTER_AUTH_SECRETS: value });
            expect(load).toThrow('BETTER_AUTH_SECRETS');
            expect(load).not.toThrow(value);
        },
    );
});
