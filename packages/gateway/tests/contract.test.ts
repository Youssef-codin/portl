import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PRODUCT_HEADERS, PRODUCTS, USER_EVENTS_TOPIC, type UserEvent } from '@portl/auth-contract';
import { consumeUserEvents } from '@portl/stub-product';
import { createRelay, type Relay } from '../../identity/src/relay.ts';
import { BASE_URL, createHarness, type Harness, ORIGIN, PASSWORD } from '../../identity/tests/harness.ts';
import { createTopic, login } from '../../identity/tests/kafka.ts';
import { MAX_BODY_BYTES } from '../src/app.ts';
import { URL_OVERRIDES } from '../src/headers.ts';
import { LIMITS } from '../src/limits.ts';
import { ROUTE_PREFIXES } from '../src/routes.ts';
import { bearer, captureLogs, type Gateway, products, serve, startGateway } from './harness.ts';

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
let reader: { close(): Promise<void> };
let dropTopic: () => Promise<void>;
const received: { method: string; path: string; headers: Headers; body: string }[] = [];
const published: UserEvent[] = [];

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
    const created = await createTopic();
    dropTopic = created.drop;
    relay = createRelay(identity.pool, { ...login('admin'), topic: created.topic });
    relay.start();
    reader = await consumeUserEvents(
        { ...login('admin'), groupId: `portl-test-${crypto.randomUUID()}`, topic: created.topic },
        (event) => {
            published.push(event);
        },
    );
});
afterAll(async () => {
    await reader.close();
    await relay.stop();
    await dropTopic();
    gateway.stop();
    identityServer.stop();
    product.stop();
    await identity.close();
});

// By user: the relay is running throughout, so another test's event can arrive at any time.
async function events(userId: string, count: number): Promise<UserEvent[]> {
    const deadline = Date.now() + 10_000;
    for (;;) {
        const found = published.filter((event) => event.userId === userId);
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
        expect(doc).toContain(`\`${USER_EVENTS_TOPIC}\``);
    });

    test("describes a user's request as a product receives it", async () => {
        const session = await identity.startSession('sign-up', 'request@example.com');
        await identity.call('/auth/open-product', { headers: session.headers, body: { product: 'blndr' } });
        const response = await identity.call('/auth/token', { headers: session.headers });
        const { token } = (await response.json()) as { token: string };

        await gateway.call('/blndr/orders', {
            headers: { ...bearer(token), 'x-original-url': '/admin', 'x-admin': 'true' },
        });

        const { headers } = received.find((request) => request.path === '/orders') ?? {};
        expect(headers?.get(PRODUCT_HEADERS.userId)).toBe(session.userId);
        expect(headers?.get(PRODUCT_HEADERS.emailVerified)).toBe('false');
        expect(headers?.has('x-original-url')).toBe(false);
        // The two the contract warns about: the client's own, and the gateway's signature.
        expect(headers?.get('x-admin')).toBe('true');
        expect(headers?.get('authorization')).toStartWith('AWS4-HMAC-SHA256 ');
    });

    test('names every URL override header, none of which reaches a product', async () => {
        const session = await identity.startSession('sign-up', 'override@example.com');
        await identity.call('/auth/open-product', { headers: session.headers, body: { product: 'blndr' } });
        const response = await identity.call('/auth/token', { headers: session.headers });
        const { token } = (await response.json()) as { token: string };
        const sent = [...URL_OVERRIDES, 'X_Original_URL', 'X-Rewrite_Url', 'x-forwarded-prefix'];

        await gateway.call('/blndr/overrides', {
            headers: {
                ...bearer(token),
                ...Object.fromEntries(sent.map((name) => [name, '/admin'])),
            },
        });

        const { headers } = received.find((request) => request.path === '/overrides') ?? {};
        expect(headers).toBeDefined();
        for (const name of sent) expect(headers?.has(name)).toBe(false);
        for (const name of URL_OVERRIDES) expect(doc.toLowerCase()).toContain(`\`${name}\``);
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

    test('shows the events a product reads', async () => {
        const response = await identity.call('/auth/sign-up/email', {
            body: { email: 'Mixed.Case@Example.com', password: PASSWORD, name: '' },
        });
        const { user } = (await response.json()) as { user: { id: string } };
        await events(user.id, 1);
        const session = {
            cookie: response.headers
                .getSetCookie()
                .map((value) => value.split(';')[0])
                .join('; '),
            origin: ORIGIN,
        };
        const update = (body: object) => identity.call('/auth/update-user', { headers: session, body });
        expect((await update({ email: 'other@example.com' })).status).toBe(400);
        await update({ image: 'https://example.com/a.png' });
        await update({ name: '<b>\n' });

        const bodies = await events(user.id, 2);
        expect(bodies.map(({ type, email, username }) => [type, email, username])).toEqual([
            ['user.created', 'mixed.case@example.com', ''],
            ['user.updated', 'mixed.case@example.com', '<b>\n'],
        ]);
        for (const body of bodies) {
            expect(Object.keys(body).sort()).toEqual(Object.keys(example).sort());
            expect(body.eventId).toMatch(/^evt_[0-9a-f]{32}$/);
            expect(body.occurredAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
        }
    });
});
