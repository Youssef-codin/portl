import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PRODUCT_EVENTS_PATH, PRODUCT_HEADERS, PRODUCTS, type UserEvent } from '@portl/auth-contract';
import { createRelay, type Relay } from '../../identity/src/relay.ts';
import { BASE_URL, createHarness, type Harness, PASSWORD } from '../../identity/tests/harness.ts';
import { MAX_BODY_BYTES } from '../src/app.ts';
import { LIMITS } from '../src/limits.ts';
import { ROUTE_PREFIXES } from '../src/routes.ts';
import { AWS, bearer, captureLogs, type Gateway, products, serve, startGateway } from './harness.ts';

// Holds docs/product-contract.md, which teams outside this repo build against, to what the code does.
const doc = await Bun.file(new URL('../../../docs/product-contract.md', import.meta.url)).text();

/** The body rows of the table whose first column is `heading`. */
function table(heading: string): string[][] {
    const lines = doc.split('\n');
    const start = lines.findIndex((line) => line.split('|')[1]?.trim() === heading);
    expect(start).toBeGreaterThan(-1);
    const rows: string[][] = [];
    for (const line of lines.slice(start + 2)) {
        if (!line.startsWith('|')) break;
        rows.push(
            line
                .split('|')
                .slice(1, -1)
                .map((cell) => cell.trim().replaceAll('`', '')),
        );
    }
    return rows;
}

const example = JSON.parse(doc.match(/```json\n([\s\S]*?)\n```/)?.[1] ?? 'null') as UserEvent;

captureLogs();

let identity: Harness;
let identityServer: ReturnType<typeof serve>;
let product: ReturnType<typeof serve>;
let gateway: Gateway;
let relay: Relay;
const received: { method: string; path: string; headers: Headers; body: string }[] = [];

beforeAll(async () => {
    identity = await createHarness({}, () => relay.wake());
    identityServer = serve(identity.app.fetch);
    // Not the stub: it hides the signature headers, which are part of what is checked here.
    product = serve(async (request) => {
        const { pathname } = new URL(request.url);
        const headers = new Headers(request.headers);
        received.push({ method: request.method, path: pathname, headers, body: await request.text() });
        return new Response();
    });
    gateway = startGateway({
        identityUrl: identityServer.url,
        upstreams: products(product.url),
        issuer: BASE_URL,
    });
    const subscriber = { product: 'blndr' as const, url: `${product.url}${PRODUCT_EVENTS_PATH}` };
    relay = createRelay(identity.pool, { subscribers: [subscriber], aws: AWS });
    relay.start();
});
afterAll(async () => {
    await relay.stop();
    gateway.stop();
    identityServer.stop();
    product.stop();
    await identity.close();
});

// By user: the relay is running throughout, so another test's event can arrive at any time.
async function events(userId: string, count: number): Promise<typeof received> {
    const deadline = Date.now() + 3000;
    for (;;) {
        const found = received.filter(
            ({ path, body }) =>
                path === PRODUCT_EVENTS_PATH && (JSON.parse(body) as UserEvent).userId === userId,
        );
        if (found.length >= count || Date.now() > deadline) return found;
        await Bun.sleep(20);
    }
}

describe('the product contract', () => {
    test('lists the headers, prefixes and limits in the code', () => {
        expect(table('Header').map(([name]) => name)).toEqual(Object.values(PRODUCT_HEADERS));
        expect(table('Product')).toEqual(PRODUCTS.map((name) => [name, ROUTE_PREFIXES[name]]));
        expect(table('Requests').map(([path, , limit]) => [path, Number(limit)])).toEqual(
            PRODUCTS.map((name) => [`${ROUTE_PREFIXES[name]}/*`, LIMITS[name]]),
        );
        expect(MAX_BODY_BYTES).toBe(6 * 1024 * 1024);
        expect(doc).toContain(`\`${PRODUCT_EVENTS_PATH}\``);
    });

    test("describes a user's request as a product receives it", async () => {
        const session = await identity.startSession('sign-up', 'request@example.com');
        await identity.call('/auth/open-product', { headers: session.headers, body: { product: 'blndr' } });
        const response = await identity.call('/auth/token', { headers: session.headers });
        const { token } = (await response.json()) as { token: string };

        await gateway.call('/blndr/orders', {
            headers: { ...bearer(token), 'x-original-url': PRODUCT_EVENTS_PATH, 'x-admin': 'true' },
        });

        const { headers } = received.find((request) => request.path === '/orders') ?? {};
        expect(headers?.get(PRODUCT_HEADERS.userId)).toBe(session.userId);
        expect(headers?.get(PRODUCT_HEADERS.emailVerified)).toBe('false');
        // The two the contract warns about: the client's own, and the gateway's signature.
        expect(headers?.get('x-original-url')).toBe(PRODUCT_EVENTS_PATH);
        expect(headers?.get('x-admin')).toBe('true');
        expect(headers?.get('authorization')).toStartWith('AWS4-HMAC-SHA256 ');
    });

    test('does not pass a preflight on', async () => {
        const before = received.filter((request) => request.method === 'OPTIONS').length;
        const response = await gateway.call('/blndr/orders', {
            method: 'OPTIONS',
            headers: { origin: 'https://app.example', 'access-control-request-method': 'POST' },
        });
        expect(response.status).toBe(401);
        expect(response.headers.get('access-control-allow-origin')).toBeNull();
        expect(received.filter((request) => request.method === 'OPTIONS')).toHaveLength(before);
    });

    test('shows the events a product receives', async () => {
        const response = await identity.call('/auth/sign-up/email', {
            body: { email: 'Mixed.Case@Example.com', password: PASSWORD, name: '' },
        });
        const { token, user } = (await response.json()) as { token: string; user: { id: string } };
        await events(user.id, 1);
        const update = (body: object) => identity.call('/auth/update-user', { headers: bearer(token), body });
        expect((await update({ email: 'other@example.com' })).status).toBe(400);
        await update({ image: 'https://example.com/a.png' });
        await update({ name: '<b>\n' });

        const sent = await events(user.id, 2);
        const bodies = sent.map(({ body }) => JSON.parse(body) as UserEvent);
        expect(bodies.map(({ type, email, username }) => [type, email, username])).toEqual([
            ['user.created', 'mixed.case@example.com', ''],
            ['user.updated', 'mixed.case@example.com', '<b>\n'],
        ]);
        for (const body of bodies) {
            expect(Object.keys(body).sort()).toEqual(Object.keys(example).sort());
            expect(body.eventId).toMatch(/^evt_[0-9a-f]{32}$/);
            expect(body.occurredAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
        }
        for (const { method, headers } of sent) {
            expect(method).toBe('POST');
            expect(headers.get('content-type')).toBe('application/json');
            for (const name of Object.values(PRODUCT_HEADERS)) expect(headers.has(name)).toBe(false);
        }
    });
});
