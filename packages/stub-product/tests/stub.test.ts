import { describe, expect, spyOn, test } from 'bun:test';
import type { UserEvent } from '@portl/auth-contract';
import { AwsV4Signer } from 'aws4fetch';
import { createEventsHandler, type SqsEvent, type SqsRecord } from '../src/events.ts';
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

const record = (event: UserEvent): SqsRecord => ({
    messageId: `msg_${event.eventId}`,
    receiptHandle: 'handle',
    body: JSON.stringify(event),
    attributes: { MessageGroupId: event.userId, MessageDeduplicationId: event.eventId },
    messageAttributes: {},
    md5OfBody: '',
    eventSource: 'aws:sqs',
    eventSourceARN: 'arn:aws:sqs:eu-central-1:123456789012:portl-stub-events.fifo',
    awsRegion: 'eu-central-1',
});

const batch = (...events: UserEvent[]): SqsEvent => ({ Records: events.map(record) });

describe('events from an event source mapping', () => {
    test('a failure holds back that user’s later events only, and a retry skips what was handled', async () => {
        const seen: string[] = [];
        let failOn: string | undefined = 'evt_a2';
        const handle = createEventsHandler((event) => {
            if (event.eventId === failOn) throw new Error('not now');
            seen.push(event.eventId);
        });
        const events = batch(
            userEvent('evt_a1', 'usr_a'),
            userEvent('evt_a2', 'usr_a'),
            userEvent('evt_b1', 'usr_b'),
            userEvent('evt_a3', 'usr_a'),
        );

        const errors = spyOn(console, 'error').mockImplementation(() => {});
        expect(await handle(events)).toEqual({
            batchItemFailures: [{ itemIdentifier: 'msg_evt_a2' }, { itemIdentifier: 'msg_evt_a3' }],
        });
        errors.mockRestore();
        expect(seen).toEqual(['evt_a1', 'evt_b1']);

        failOn = undefined;
        expect(await handle(events)).toEqual({ batchItemFailures: [] });
        expect(seen).toEqual(['evt_a1', 'evt_b1', 'evt_a2', 'evt_a3']);
    });

    test('a failure without an Error does not fail the whole batch', async () => {
        const handle = createEventsHandler((event) =>
            event.userId === 'usr_a' ? Promise.reject(null) : undefined,
        );
        const events = batch(userEvent('evt_a1', 'usr_a'), userEvent('evt_b1', 'usr_b'));

        const errors = spyOn(console, 'error').mockImplementation(() => {});
        const response = await handle(events);
        errors.mockRestore();
        expect(response).toEqual({ batchItemFailures: [{ itemIdentifier: 'msg_evt_a1' }] });
    });

    test('the stub Lambda takes a batch as well as a function URL request', async () => {
        expect(await handler(batch(userEvent('evt_stub')))).toEqual({ batchItemFailures: [] });
    });
});
