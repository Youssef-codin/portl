import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    setDefaultTimeout,
    spyOn,
    test,
} from 'bun:test';
import type { UserEvent } from '@portl/auth-contract';
import type { RelayConfig } from '../src/config.ts';
import { createRelay, type Relay, type RelayTiming } from '../src/relay.ts';
import { startEvents } from './events.ts';
import { createHarness, type Harness, PASSWORD } from './harness.ts';

setDefaultTimeout(20_000);

let identity: Harness;
let sns: ReturnType<typeof startEvents>;
let running: Relay | undefined;
const closers: (() => Promise<void>)[] = [];
const logs: string[] = [];
let spy: { mockRestore(): void };

beforeAll(async () => {
    identity = await createHarness({}, () => running?.wake());
});
afterAll(() => identity.close());

beforeEach(async () => {
    logs.length = 0;
    spy = spyOn(console, 'error').mockImplementation((...args) => logs.push(args.join(' ')));
    await identity.pool.query('truncate outbox');
    sns = startEvents();
    closers.push(sns.stop);
});
afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    running = undefined;
    spy.mockRestore();
});

// Long sleeps and delays, so that nothing happens unless a test asks for it.
function startRelay(timing: Partial<RelayTiming> = {}, config: Partial<RelayConfig> = {}) {
    const relay = createRelay(
        identity.pool,
        { ...sns.relay, ...config },
        { idleMs: 60_000, retryBaseMs: 60_000, retryMaxMs: 60_000, publishTimeoutMs: 2_000, ...timing },
    );
    closers.push(() => relay.stop());
    relay.start();
    running = relay;
    return relay;
}

/** The events a product receives from now on. */
function readEvents() {
    const received: UserEvent[] = [];
    sns.subscribe((event) => {
        received.push(event);
    });
    return received;
}

async function eventually<T>(check: () => T | Promise<T>, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            return await check();
        } catch (error) {
            if (Date.now() > deadline) throw error;
            await Bun.sleep(25);
        }
    }
}

let users = 0;
const email = () => `relay${++users}@example.com`;

interface Row {
    type: string;
    attempts: number;
    sent: boolean;
    lastError: string | null;
    dueInMs: number;
}

async function outbox(): Promise<Row[]> {
    const { rows } = await identity.pool.query<Row>(
        `select type, attempts, "sentAt" is not null as sent, "lastError",
        (extract(epoch from "nextAttemptAt" - now()) * 1000)::float8 as "dueInMs"
        from outbox order by "occurredAt"`,
    );
    return rows;
}

describe('publishing', () => {
    test('publishes a new user at once and marks it sent', async () => {
        const received = readEvents();
        startRelay();
        const address = email();
        const { userId } = await identity.startSession('sign-up', address);

        await eventually(() => expect(received).toHaveLength(1));
        expect(received[0]).toEqual({
            eventId: expect.stringMatching(/^evt_[0-9a-f]{32}$/),
            type: 'user.created',
            userId,
            email: address,
            username: 'sara',
            occurredAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/),
        });
        await eventually(async () =>
            expect(await outbox()).toMatchObject([{ attempts: 1, sent: true, lastError: null }]),
        );
    });

    test("keeps one user's events in order", async () => {
        const received = readEvents();
        const session = await identity.startSession('sign-up', email());
        for (const name of ['b', 'c', 'd']) {
            await identity.call('/auth/update-user', { headers: session.headers, body: { name } });
        }
        startRelay({ batchSize: 2 });

        await eventually(() => expect(received).toHaveLength(4));
        expect(received.map((event) => event.username)).toEqual(['sara', 'b', 'c', 'd']);
    });

    test('holds back a user’s later events while an earlier one is not sent', async () => {
        const { userId } = await identity.startSession('sign-up', email());
        await identity.pool.query(`update outbox set "nextAttemptAt" = now() + interval '1 hour'`);
        await identity.pool.query(
            `insert into outbox (type, "userId", email, username) values ('user.updated', $1, 'x', 'x')`,
            [userId],
        );
        const other = await identity.startSession('sign-up', email());
        const received = readEvents();
        startRelay();

        await eventually(() => expect(received.map((event) => event.userId)).toEqual([other.userId]));
        await Bun.sleep(200);
        expect(received).toHaveLength(1);
    });
});

describe('batches', () => {
    const insert = (count: number, username: string) =>
        identity.pool.query(
            `insert into outbox (type, "userId", email, username)
            select 'user.created', 'usr_batch' || n, 'x', $2 from generate_series(1, $1::int) n`,
            [count, username],
        );

    test('sends at most ten events in one request', async () => {
        await insert(25, 'x');
        const received = readEvents();
        startRelay();

        await eventually(() => expect(received).toHaveLength(25));
        expect(sns.requests).toHaveLength(3);
    });

    test('keeps a request under the size SNS takes', async () => {
        await insert(3, 'x'.repeat(100 * 1024));
        const received = readEvents();
        startRelay();

        await eventually(() => expect(received).toHaveLength(3));
        expect(sns.requests).toHaveLength(2);
    });

    test('escapes what SNS would refuse', async () => {
        const username = 'a\u0001\uFFFE\uFFFF<b>&\n';
        await insert(1, username);
        const bodies: string[] = [];
        sns.refuseWith((body) => {
            bodies.push(body);
            return undefined;
        });
        const received = readEvents();
        startRelay();

        await eventually(() => expect(received[0]?.username).toBe(username));
        expect(new URLSearchParams(bodies[0]).toString()).not.toMatch(/%EF%BF%B[EF]|%01/);
    });

    test('marks only the acknowledged events of a batch as sent', async () => {
        await insert(2, 'x');
        sns.refuseWith((body) => {
            const id = (n: number) =>
                new URLSearchParams(body).get(`PublishBatchRequestEntries.member.${n}.Id`);
            return new Response(
                `<PublishBatchResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/"><PublishBatchResult>
                <Successful><member><Id>${id(1)}</Id><MessageId>1</MessageId></member></Successful>
                <Failed><member><Id>${id(2)}</Id><Code>InternalError</Code><SenderFault>false</SenderFault></member></Failed>
                </PublishBatchResult></PublishBatchResponse>`,
                { headers: { 'content-type': 'text/xml' } },
            );
        });
        startRelay();

        await eventually(async () => {
            const rows = await outbox();
            expect(rows.map((row) => row.sent).sort()).toEqual([false, true]);
            expect(rows.find((row) => !row.sent)?.lastError).toBe('InternalError');
        });
    });
});

describe('when SNS does not acknowledge', () => {
    test('keeps the event, backs off, and logs neither email nor password', async () => {
        // Nothing listens on port 1.
        startRelay({ retryBaseMs: 30_000 }, { endpoint: 'http://127.0.0.1:1' });
        const address = email();
        await identity.startSession('sign-up', address);

        const [row] = await eventually(async () => {
            const rows = await outbox();
            expect(rows[0]?.lastError).toBeString();
            return rows;
        });
        expect(row).toMatchObject({ attempts: 1, sent: false });
        expect(row?.dueInMs).toBeGreaterThan(25_000);
        expect(row?.dueInMs).toBeLessThanOrEqual(30_000);
        expect(logs.join('\n')).toContain('publishing 1 event(s) failed');
        expect(logs.join('\n')).not.toContain(address);
        expect(logs.join('\n')).not.toContain(PASSWORD);
        expect(logs.join('\n')).not.toContain(sns.relay.secretAccessKey);
    });

    test('gives up on a request that gets no answer', async () => {
        const silent = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Promise(() => {}) });
        closers.push(() => silent.stop(true));
        await identity.startSession('sign-up', email());
        startRelay({ publishTimeoutMs: 200 }, { endpoint: `http://127.0.0.1:${silent.port}` });

        await eventually(async () => expect((await outbox())[0]?.lastError).toBeString(), 3_000);
    });

    test('keeps the event when the key is refused', async () => {
        await identity.startSession('sign-up', email());
        const received = readEvents();
        startRelay({}, { secretAccessKey: 'wrong' });

        await eventually(async () =>
            expect(await outbox()).toMatchObject([{ sent: false, lastError: 'SignatureDoesNotMatch' }]),
        );
        expect(received).toHaveLength(0);
    });

    test('publishes it once SNS is back', async () => {
        await identity.startSession('sign-up', email());
        await identity.pool.query(
            `update outbox set attempts = 3, "lastError" = 'Error', "nextAttemptAt" = now() - interval '1 second'`,
        );
        const received = readEvents();
        startRelay();

        await eventually(() => expect(received).toHaveLength(1));
        await eventually(async () =>
            expect(await outbox()).toMatchObject([{ attempts: 4, sent: true, lastError: null }]),
        );
    });
});

describe('pruning', () => {
    test('deletes sent events once they are older than the replay window', async () => {
        for (let i = 0; i < 3; i++) await identity.startSession('sign-up', email());
        await identity.pool.query(
            `with ordered as (select "eventId", row_number() over (order by "occurredAt") as n from outbox)
            update outbox o set "sentAt" = case n when 1 then now() - interval '8 days'
                when 2 then now() - interval '6 days' end,
                "nextAttemptAt" = now() + interval '1 hour'
            from ordered where o."eventId" = ordered."eventId"`,
        );
        startRelay({ keepSentMs: 7 * 24 * 60 * 60_000 });

        await eventually(async () => expect((await outbox()).map((row) => row.sent)).toEqual([true, false]));
    });
});
