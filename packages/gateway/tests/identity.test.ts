import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { JWKS_PATH } from '@portl/auth-contract';
import {
    captureLogs,
    createSigningKey,
    fakeIdentity,
    type Gateway,
    products,
    startGateway,
} from './harness.ts';

captureLogs();

let identity: ReturnType<typeof fakeIdentity>;
let gateway: Gateway;
let reply = () => Response.json({});

beforeAll(async () => {
    const key = await createSigningKey('current');
    identity = fakeIdentity([key.jwk], () => reply());
    gateway = startGateway({ identityUrl: identity.url, upstreams: products('http://127.0.0.1:1') });
});
afterAll(() => {
    gateway.stop();
    identity.stop();
});

function lastRequest() {
    const last = identity.requests.at(-1);
    if (!last) throw new Error('identity received nothing');
    return last;
}

describe('/auth forwarding', () => {
    test('passes the request through with its credentials, unsigned', async () => {
        const sent = {
            authorization: 'Bearer session-token',
            cookie: 'better-auth.session_token=abc',
            origin: 'https://app.example.com',
            'sec-fetch-site': 'cross-site',
            'sec-fetch-mode': 'cors',
            'content-type': 'application/json',
        };
        await gateway.call('/auth/sign-in/email?next=%2Fa+b', {
            method: 'POST',
            headers: sent,
            body: '{"a":1}',
        });

        const { method, url, headers, body } = lastRequest();
        expect(method).toBe('POST');
        expect(url.pathname + url.search).toBe('/auth/sign-in/email?next=%2Fa+b');
        expect(body).toBe('{"a":1}');
        for (const [name, value] of Object.entries(sent)) expect(headers.get(name)).toBe(value);
        expect(headers.get('x-request-id')).toBeString();
        expect(headers.get('x-amz-date')).toBeNull();
    });

    test('names exactly one client address, whatever the client claimed', async () => {
        await gateway.call('/auth/token', {
            headers: {
                'x-forwarded-for': '203.0.113.9, 198.51.100.4',
                x_forwarded_for: '203.0.113.9',
                'x-real-ip': '203.0.113.9',
                forwarded: 'for=203.0.113.9',
                'x-user-id': 'usr_admin',
                'x-access-token': 'chosen-by-client',
            },
        });
        const { headers } = lastRequest();
        expect(headers.get('x-forwarded-for')).toBe('127.0.0.1');
        for (const name of ['x_forwarded_for', 'x-real-ip', 'forwarded', 'x-user-id', 'x-access-token']) {
            expect(headers.get(name)).toBeNull();
        }
    });

    test('takes the address the proxy added, when a proxy is trusted', async () => {
        const behindProxy = startGateway({
            identityUrl: identity.url,
            upstreams: products('http://127.0.0.1:1'),
            trustProxy: true,
        });
        try {
            const forwarded = async (value: string) => {
                await behindProxy.call('/auth/token', { headers: { 'x-forwarded-for': value } });
                return lastRequest().headers.get('x-forwarded-for');
            };
            expect(await forwarded('203.0.113.9, 198.51.100.4')).toBe('198.51.100.4');
            expect(await forwarded('2001:db8::1')).toBe('2001:db8::1');
            expect(await forwarded('not-an-address')).toBe('127.0.0.1');
        } finally {
            behindProxy.stop();
        }
    });

    test('returns every cookie and leaves redirects to the client', async () => {
        reply = () => {
            const headers = new Headers({ location: 'https://app.example.com/done' });
            headers.append('set-cookie', 'one=1; Path=/; HttpOnly');
            headers.append('set-cookie', 'two=2; Expires=Wed, 21 Oct 2026 07:28:00 GMT');
            return new Response(null, { status: 302, headers });
        };
        const response = await gateway.call('/auth/callback');
        reply = () => Response.json({});

        expect(response.status).toBe(302);
        expect(response.headers.get('location')).toBe('https://app.example.com/done');
        expect(response.headers.getSetCookie()).toEqual([
            'one=1; Path=/; HttpOnly',
            'two=2; Expires=Wed, 21 Oct 2026 07:28:00 GMT',
        ]);
    });

    test('serves the public keys', async () => {
        const response = await gateway.call(JWKS_PATH);
        expect(response.status).toBe(200);
        expect(((await response.json()) as { keys: unknown[] }).keys).toHaveLength(1);
    });

    test('keeps dot segments from reaching other identity paths', async () => {
        const before = identity.requests.length;
        expect(await gateway.raw('/auth/../internal')).toStartWith('HTTP/1.1 404');
        expect(identity.requests.length).toBe(before);
    });

    test('answers 502 when identity is down', async () => {
        const own = startGateway({ identityUrl: 'http://127.0.0.1:1', upstreams: products(identity.url) });
        try {
            expect((await own.call('/auth/token')).status).toBe(502);
        } finally {
            own.stop();
        }
    });
});
