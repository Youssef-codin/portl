import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Echo } from '@portl/stub-product';
import { MAX_BODY_BYTES } from '../src/app.ts';
import {
    AWS,
    bearer,
    captureLogs,
    createSigningKey,
    fakeIdentity,
    type Gateway,
    products,
    type SigningKey,
    serve,
    startGateway,
    stubProduct,
} from './harness.ts';

const logs = captureLogs();

let key: SigningKey;
let token: string;
let identity: ReturnType<typeof fakeIdentity>;
let pay: ReturnType<typeof stubProduct>;
let blndr: ReturnType<typeof stubProduct>;
let gateway: Gateway;

beforeAll(async () => {
    key = await createSigningKey('current');
    token = await key.token();
    identity = fakeIdentity([key.jwk]);
    pay = stubProduct();
    blndr = stubProduct();
    gateway = startGateway({ identityUrl: identity.url, upstreams: { nexuspay: pay.url, blndr: blndr.url } });
});
afterAll(() => {
    gateway.stop();
    identity.stop();
    pay.stop();
    blndr.stop();
});

/** The stub answers 403 to a bad signature, so a 200 also means the request was signed correctly. */
async function echo(path: string, init: RequestInit = {}): Promise<Echo> {
    const response = await gateway.call(path, {
        ...init,
        headers: { ...bearer(token), ...(init.headers as Record<string, string>) },
    });
    expect(response.status).toBe(200);
    return (await response.json()) as Echo;
}

describe('routing', () => {
    test('picks the product by prefix and removes it', async () => {
        const cases = [
            ['/pay', pay, '/'],
            ['/pay/', pay, '/'],
            ['/pay/invoices/7', pay, '/invoices/7'],
            ['/blndr/orders/', blndr, '/orders/'],
            ['/blndr/pay', blndr, '/pay'],
        ] as const;
        for (const [path, upstream, expected] of cases) {
            const before = upstream.hits;
            expect((await echo(path)).path).toBe(expected);
            expect(upstream.hits).toBe(before + 1);
        }
    });

    test('answers 404 for anything else', async () => {
        const before = pay.hits + blndr.hits;
        for (const path of ['/', '/payments', '/blnd', '/Pay/x', '/auth', '/admin']) {
            expect((await gateway.call(path, { headers: bearer(token) })).status).toBe(404);
        }
        expect(pay.hits + blndr.hits).toBe(before);
    });

    test('answers 400 when the Host header makes no URL', async () => {
        for (const host of ['[', 'a b', '']) {
            const response = await gateway.raw('/blndr/orders', { ...bearer(token), host });
            expect(response).toStartWith('HTTP/1.1 400');
        }
        expect(logs.filter((line) => line.includes(' GET - 400 '))).toHaveLength(3);
    });

    test('checks the audience of the product a dot-segment path ends up at', async () => {
        const payOnly = bearer(await key.token({ aud: ['nexuspay'] }));
        const before = blndr.hits;
        for (const path of ['/pay/../blndr/orders', '/pay/%2e%2e/blndr/orders']) {
            expect(await gateway.raw(path, payOnly)).toStartWith('HTTP/1.1 403');
        }
        expect(blndr.hits).toBe(before);
    });

    test('cannot be made to send the signed request to another host', async () => {
        let leaked = 0;
        const attacker = serve(() => {
            leaked++;
            return new Response();
        });
        const host = new URL(attacker.url).host;
        try {
            for (const path of [`/pay//${host}/steal`, `/pay/\\\\${host}/steal`, `/pay/@${host}/steal`]) {
                const response = await gateway.raw(path, bearer(token));
                expect(response).toStartWith('HTTP/1.1 200');
            }
            expect(leaked).toBe(0);
        } finally {
            attacker.stop();
        }
    });
});

describe('what a product receives', () => {
    test('identifies the user from the token alone', async () => {
        const { headers } = await echo('/blndr/orders', {
            headers: bearer(await key.token({ sub: 'usr_sara', email_verified: true })),
        });
        expect(headers['x-user-id']).toBe('usr_sara');
        expect(headers['x-email-verified']).toBe('true');
        expect(headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    });

    test('gets the access token in X-Access-Token, without the Bearer scheme', async () => {
        const { headers } = await echo('/blndr/orders', {
            headers: { 'X-Access-Token': 'chosen-by-client', X_Access_Token: 'chosen-by-client' },
        });
        expect(headers['x-access-token']).toBe(token);
        expect(Object.values(headers)).not.toContain('chosen-by-client');
        expect(logs.join('\n')).not.toContain(token);
    });

    test('ignores identity headers sent by the client', async () => {
        const { headers } = await echo('/blndr/orders', {
            headers: {
                'X-User-Id': 'usr_admin',
                X_User_Id: 'usr_admin',
                'x_user-id': 'usr_admin',
                'X-Email-Verified': 'true',
                'X-Request-Id': 'chosen-by-client',
                X_Request_Id: 'chosen-by-client',
            },
        });
        expect(headers['x-user-id']).toBe('usr_test');
        expect(headers['x-email-verified']).toBe('false');
        expect(headers['x-request-id']).not.toBe('chosen-by-client');
        expect(Object.values(headers)).not.toContain('usr_admin');
        expect(Object.values(headers)).not.toContain('chosen-by-client');
    });

    test('cannot be told to drop them through Connection', async () => {
        const response = await gateway.raw('/blndr/orders', {
            ...bearer(token),
            connection: 'x-user-id, x-secret, not a header',
            'x-secret': 'hop',
        });
        expect(response).toStartWith('HTTP/1.1 200');
        const { headers } = JSON.parse(response.slice(response.indexOf('{'), response.lastIndexOf('}') + 1));
        expect(headers['x-user-id']).toBe('usr_test');
    });

    test('carries no Authorization, cookie or forwarding headers', async () => {
        const { headers } = await echo('/blndr/orders', {
            headers: {
                cookie: 'better-auth.session_token=secret',
                'x-forwarded-for': '203.0.113.9',
                forwarded: 'for=203.0.113.9',
                'x-real-ip': '203.0.113.9',
                'x-amz-security-token': 'from-the-client',
                'x-custom': 'kept',
            },
        });
        for (const name of ['authorization', 'cookie', 'x-forwarded-for', 'forwarded', 'x-real-ip']) {
            expect(headers).not.toHaveProperty(name);
        }
        expect(JSON.stringify(headers)).not.toContain('from-the-client');
        expect(headers['x-custom']).toBe('kept');
    });

    test('gets the method, query and body unchanged', async () => {
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
            const received = await echo('/blndr/orders?id=1&id=2', {
                method,
                headers: { 'content-type': 'application/json' },
                body: '{"name":"قهوة"}',
            });
            expect(received.method).toBe(method);
            expect(received.query).toBe('id=1&id=2');
            expect(received.body).toBe('{"name":"قهوة"}');
            expect(received.headers['content-type']).toBe('application/json');
        }
        expect((await echo('/blndr/orders', { method: 'POST' })).body).toBe('');
    });
});

describe('signature', () => {
    test('holds for awkward paths and queries', async () => {
        const paths = [
            "/a%20b/c+d/e:f@g/!'()*",
            '/%D9%82%D9%87%D9%88%D8%A9/%2F/%25',
            '/a//b///',
            '/a|b^c[d]',
            '/x;y=1,2$3&4',
        ];
        for (const path of paths) await echo(`/blndr${path}`);

        const queries = ["q=a+b%20c&q=!'()*", 'b=2&a=1&a=0', 'flag&empty=&=nameless&&', 'k%3D=v%26&x=%2B'];
        for (const query of queries) await echo(`/blndr/search?${query}`);
        expect((await echo('/blndr/search?q=a+b&x=%2B')).query).toBe('q=a%20b&x=%2B');
    });

    test('covers the headers a product trusts', async () => {
        let authorization = '';
        const upstream = serve((request) => {
            authorization = request.headers.get('authorization') ?? '';
            return new Response();
        });
        const own = startGateway({ identityUrl: identity.url, upstreams: products(upstream.url) });
        try {
            await own.call('/pay/x', {
                method: 'POST',
                headers: { ...bearer(token), 'content-type': 'text/plain' },
                body: 'hi',
            });
            expect(authorization).toContain(`Credential=${AWS.accessKeyId}/`);
            expect(authorization).toContain(`/${AWS.region}/lambda/aws4_request`);
            expect(authorization).toContain(
                'SignedHeaders=content-type;host;x-access-token;x-amz-content-sha256;x-amz-date;' +
                    'x-email-verified;x-request-id;x-user-id,',
            );
        } finally {
            own.stop();
            upstream.stop();
        }
    });

    test('works with temporary credentials, which stay out of the echo', async () => {
        const aws = { ...AWS, sessionToken: 'temporary-session-token' };
        const upstream = stubProduct(aws);
        const own = startGateway({ identityUrl: identity.url, upstreams: products(upstream.url), aws });
        try {
            const response = await own.call('/pay/x', { headers: bearer(token) });
            expect(response.status).toBe(200);
            expect(await response.text()).not.toContain('temporary-session-token');
        } finally {
            own.stop();
            upstream.stop();
        }
    });

    test('is rejected by the product when the key is wrong', async () => {
        const aws = { ...AWS, secretAccessKey: 'not-the-key' };
        const own = startGateway({ identityUrl: identity.url, upstreams: products(pay.url), aws });
        try {
            expect((await own.call('/pay/x', { headers: bearer(token) })).status).toBe(403);
        } finally {
            own.stop();
        }
    });
});

describe('responses', () => {
    async function through(
        respond: (request: Request) => Response | Promise<Response>,
        run: (own: Gateway) => Promise<void>,
        upstreamTimeoutMs?: number,
    ) {
        const upstream = serve(respond);
        const own = startGateway(
            { identityUrl: identity.url, upstreams: products(upstream.url) },
            { upstreamTimeoutMs },
        );
        try {
            await run(own);
        } finally {
            own.stop();
            upstream.stop();
        }
    }

    test('pass status, headers and body back without cookies', async () => {
        await through(
            () =>
                new Response('made', {
                    status: 201,
                    headers: {
                        'x-product': 'yes',
                        'x-request-id': 'from-product',
                        'set-cookie': 'better-auth.session_token=planted',
                    },
                }),
            async (own) => {
                const response = await own.call('/pay/x', { headers: bearer(token) });
                expect(response.status).toBe(201);
                expect(await response.text()).toBe('made');
                expect(response.headers.get('x-product')).toBe('yes');
                expect(response.headers.get('set-cookie')).toBeNull();
                expect(response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
            },
        );
    });

    test('do not follow redirects', async () => {
        await through(
            () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:1/away' } }),
            async (own) => {
                const response = await own.call('/pay/x', { headers: bearer(token) });
                expect(response.status).toBe(302);
                expect(response.headers.get('location')).toBe('http://127.0.0.1:1/away');
            },
        );
    });

    test('keep compressed bytes and their headers together', async () => {
        const compressed = Bun.gzipSync('hello '.repeat(100));
        await through(
            () => new Response(compressed, { headers: { 'content-encoding': 'gzip' } }),
            async (own) => {
                const response = await fetch(`${own.url}/pay/x`, {
                    headers: { ...bearer(token), 'accept-encoding': 'gzip' },
                    decompress: false,
                });
                expect(response.headers.get('content-encoding')).toBe('gzip');
                expect(new Uint8Array(await response.arrayBuffer())).toEqual(compressed);
            },
        );
    });

    test('do not ask for compression the client did not ask for', async () => {
        await through(
            (request) => new Response(request.headers.get('accept-encoding')),
            async (own) => {
                const response = await own.raw('/pay/x', bearer(token));
                expect(response).toEndWith('identity');
            },
        );
    });

    test('allow empty bodies', async () => {
        await through(
            () => new Response(null, { status: 204 }),
            async (own) => {
                expect((await own.call('/pay/x', { headers: bearer(token) })).status).toBe(204);
            },
        );
    });

    test('forward HEAD as HEAD, keeping the length', async () => {
        let method = '';
        await through(
            (request) => {
                method = request.method;
                return new Response('twelve bytes');
            },
            async (own) => {
                const response = await own.call('/pay/x', { method: 'HEAD', headers: bearer(token) });
                expect(method).toBe('HEAD');
                expect(response.headers.get('content-length')).toBe('12');
                expect(await response.text()).toBe('');
            },
        );
    });

    test('turn an unreachable product into 502', async () => {
        const own = startGateway({ identityUrl: identity.url, upstreams: products('http://127.0.0.1:1') });
        try {
            const response = await own.call('/pay/x?code=secret', { headers: bearer(token) });
            expect(response.status).toBe(502);
            expect(logs.join('\n')).not.toContain('secret');
        } finally {
            own.stop();
        }
    });

    test('turn a silent product into 504', async () => {
        await through(
            async () => {
                await Bun.sleep(500);
                return new Response();
            },
            async (own) => {
                expect((await own.call('/pay/x', { headers: bearer(token) })).status).toBe(504);
            },
            50,
        );
    });

    test('refuse a body over the function URL limit', async () => {
        const before = blndr.hits;
        const body = new Uint8Array(MAX_BODY_BYTES + 1);
        const declared = await gateway.call('/blndr/upload', {
            method: 'POST',
            headers: bearer(token),
            body,
        });
        expect(declared.status).toBe(413);
        expect(declared.headers.get('x-request-id')).toBeString();

        const chunked = await gateway.call('/blndr/upload', {
            method: 'POST',
            headers: bearer(token),
            body: new Blob([body]).stream(),
        });
        expect(chunked.status).toBe(413);
        expect(blndr.hits).toBe(before);
    });

    test('accept a streamed body under the limit', async () => {
        const received = await echo('/blndr/upload', {
            method: 'POST',
            body: new Blob(['streamed']).stream(),
        });
        expect(received.body).toBe('streamed');
    });
});

describe('logs', () => {
    test('have one line per request, matching its request id', async () => {
        const response = await gateway.call('/blndr/orders?access_token=in-the-query', {
            method: 'POST',
            headers: { ...bearer(token), cookie: 'session=in-a-cookie' },
            body: 'password=in-the-body',
        });
        const id = response.headers.get('x-request-id');
        const lines = logs.filter((line) => line.includes(String(id)));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/POST \/blndr\/orders 200 \d+ms product=blndr user=usr_test$/);

        await gateway.call('/auth/reset-password/reset-secret?token=in-the-query');
        const all = logs.join('\n');
        expect(all).toContain('/auth/reset-password/[redacted]');
        const secrets = [
            token,
            'in-the-query',
            'in-a-cookie',
            'in-the-body',
            'reset-secret',
            AWS.secretAccessKey,
        ];
        for (const secret of secrets) expect(all).not.toContain(secret);
    });
});
