import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config.ts';

const env = {
    DATABASE_URL: 'postgres://localhost/portl',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    BETTER_AUTH_URL: 'https://api.example.com/auth',
};

describe('loadConfig', () => {
    test('reads the environment', () => {
        const config = loadConfig({ ...env, TRUSTED_ORIGINS: 'https://a.example, https://b.example' });
        expect(config.baseUrl).toBe('https://api.example.com/auth');
        expect(config.trustedOrigins).toEqual(['https://a.example', 'https://b.example']);
        expect(config.port).toBe(3001);
        expect(config.rateLimit).toBe(true);
    });

    test.each(['DATABASE_URL', 'BETTER_AUTH_SECRET', 'BETTER_AUTH_URL'])('requires %s', (name) => {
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
