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
});
