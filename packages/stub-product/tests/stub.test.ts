import { describe, expect, test } from 'bun:test';
import type { UserEvent } from '@portl/auth-contract';
import { AwsV4Signer } from 'aws4fetch';
import { createEventsHandler, type KafkaRecord, type SelfManagedKafkaEvent } from '../src/events.ts';
import { type Echo, handler } from '../src/handler.ts';
import { createLocalStub } from '../src/local.ts';

const credentials = { region: 'eu-central-1', accessKeyId: 'AKIDTEST', secretAccessKey: 'secret' };
const stub = createLocalStub(credentials);
const TARGET = 'http://stub.test/orders?b=2&a=1';

async function signed(overrides: Partial<ConstructorParameters<typeof AwsV4Signer>[0]> = {}) {
    const { url, headers, method, body } = await new AwsV4Signer({
        ...credentials,
        service: 'lambda',
        url: TARGET,
        method: 'POST',
        headers: { 'x-user-id': 'usr_1' },
        body: 'hello',
        allHeaders: true,
        ...overrides,
    }).sign();
    return { url: url.toString(), init: { method, headers, body: body as string } };
}

const status = async ({ url, init }: { url: string; init: RequestInit }, on = stub) =>
    (await on(new Request(url, init))).status;

describe('local function URL', () => {
    test('runs the handler for a signed request', async () => {
        const { url, init } = await signed();
        const response = await stub(new Request(url, init));
        expect(response.status).toBe(200);
        const echo = (await response.json()) as Echo;
        expect(echo).toMatchObject({ method: 'POST', path: '/orders', query: 'b=2&a=1', body: 'hello' });
        expect(echo.headers['x-user-id']).toBe('usr_1');
        expect(echo.headers).not.toHaveProperty('authorization');
    });

    test('rejects an unsigned request', async () => {
        expect(await status({ url: TARGET, init: { method: 'GET' } })).toBe(403);
    });

    test('rejects the wrong credentials, region or service', async () => {
        for (const wrong of [
            { secretAccessKey: 'other' },
            { accessKeyId: 'OTHER' },
            { region: 'us-east-1' },
            { service: 's3' },
        ]) {
            expect(await status(await signed(wrong))).toBe(403);
        }
    });

    test('rejects a stale signature', async () => {
        expect(await status(await signed({ datetime: '20200101T000000Z' }))).toBe(403);
    });

    test('rejects a request changed after signing', async () => {
        const original = await signed();
        const headers = new Headers(original.init.headers);
        headers.set('x-user-id', 'usr_2');
        const changes = [
            { url: original.url.replace('/orders', '/refunds'), init: original.init },
            { url: original.url.replace('b=2', 'b=3'), init: original.init },
            { url: original.url, init: { ...original.init, method: 'PUT' } },
            { url: original.url, init: { ...original.init, body: 'other' } },
            { url: original.url, init: { ...original.init, headers } },
        ];
        for (const changed of changes) expect(await status(changed)).toBe(403);
        expect(await status(original)).toBe(200);
    });

    test('rejects a session token that is not its own', async () => {
        const temporary = createLocalStub({ ...credentials, sessionToken: 'session-1' });
        const original = await signed({ sessionToken: 'session-1' });
        const withToken = (token: string | null) => {
            const headers = new Headers(original.init.headers);
            if (token === null) headers.delete('x-amz-security-token');
            else headers.set('x-amz-security-token', token);
            return { url: original.url, init: { ...original.init, headers } };
        };

        expect(await status(original, temporary)).toBe(200);
        expect(await status(withToken('session-2'), temporary)).toBe(403);
        expect(await status(withToken(null), temporary)).toBe(403);
        // Long-term credentials take no token at all.
        expect(await status(original)).toBe(403);
    });
});

const userEvent = (eventId: string, userId = 'usr_1'): UserEvent => ({
    eventId,
    type: 'user.created',
    userId,
    email: 'sara@example.com',
    username: 'sara',
    occurredAt: '2026-11-28T20:31:00.000000Z',
});

const record = (event: UserEvent, partition: number, offset: number): KafkaRecord => ({
    topic: 'identity.user-events',
    partition,
    offset,
    timestamp: 1764361860000,
    timestampType: 'CREATE_TIME',
    key: Buffer.from(event.userId).toString('base64'),
    value: Buffer.from(JSON.stringify(event)).toString('base64'),
    headers: [],
});

const batch = (records: KafkaRecord[]): SelfManagedKafkaEvent => {
    const grouped: Record<string, KafkaRecord[]> = {};
    for (const r of records) {
        const key = `${r.topic}-${r.partition}`;
        grouped[key] = [...(grouped[key] ?? []), r];
    }
    return { eventSource: 'SelfManagedKafka', bootstrapServers: 'redpanda.test:9093', records: grouped };
};

describe('events from an event source mapping', () => {
    test('decodes every record, each partition in order', async () => {
        const seen: string[] = [];
        const handle = createEventsHandler((event) => {
            seen.push(event.eventId);
        });
        await handle(
            batch([
                record(userEvent('evt_a1', 'usr_a'), 0, 4),
                record(userEvent('evt_b1', 'usr_b'), 1, 9),
                record(userEvent('evt_a2', 'usr_a'), 0, 5),
            ]),
        );
        expect(seen).toEqual(['evt_a1', 'evt_a2', 'evt_b1']);
    });

    test('skips an event it has handled, also when AWS retries a batch', async () => {
        const seen: string[] = [];
        let failOn: string | undefined = 'evt_2';
        const handle = createEventsHandler((event) => {
            if (event.eventId === failOn) throw new Error('not now');
            seen.push(event.eventId);
        });
        const retried = batch([record(userEvent('evt_1'), 0, 0), record(userEvent('evt_2'), 0, 1)]);

        await expect(handle(retried)).rejects.toThrow('not now');
        failOn = undefined;
        await handle(retried);
        await handle(batch([record(userEvent('evt_2'), 0, 1)]));
        expect(seen).toEqual(['evt_1', 'evt_2']);
    });

    test('the stub Lambda takes a batch as well as a function URL request', async () => {
        expect(await handler(batch([record(userEvent('evt_stub'), 0, 0)]))).toBeUndefined();
    });
});
