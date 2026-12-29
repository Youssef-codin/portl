import { afterAll, describe, expect, test } from 'bun:test';
import { captureLogs, fakeIdentity, products, startGateway } from './harness.ts';

captureLogs();

const identity = fakeIdentity([]);
const setup = { identityUrl: identity.url, upstreams: products(identity.url) };
const gateway = startGateway({ ...setup, issuer: 'https://api.example.com/auth', trustProxy: true });
const direct = startGateway({ ...setup, issuer: 'https://api.example.com/auth' });
afterAll(() => {
    gateway.stop();
    direct.stop();
    identity.stop();
});

const over = (protocol: string) => ({ headers: { 'x-forwarded-proto': protocol } });

describe('plain HTTP', () => {
    test('is redirected to the public URL, and never reaches identity', async () => {
        const response = await gateway.call('/auth/ok?a=1', over('http'));
        expect(response.status).toBe(308);
        expect(response.headers.get('location')).toBe('https://api.example.com/auth/ok?a=1');
        expect(identity.requests).toHaveLength(0);
    });

    test("cannot be hidden by a value the client sent, since the router's comes last", async () => {
        expect((await gateway.call('/auth/ok', over('https, http'))).status).toBe(308);
    });

    test('cannot send a browser to another host', async () => {
        const response = await gateway.call('//other.example/x', over('http'));
        expect(response.headers.get('location')).toStartWith('https://api.example.com/');
    });

    test('is not redirected over HTTPS, or without a proxy in front', async () => {
        expect((await gateway.call('/auth/ok', over('https'))).status).toBe(200);
        expect((await direct.call('/auth/ok', over('http'))).status).toBe(200);
    });
});
