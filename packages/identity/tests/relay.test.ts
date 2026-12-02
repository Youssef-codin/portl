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
import { USER_EVENTS_TOPIC, type UserEvent } from '@portl/auth-contract';
import { consumeUserEvents } from '@portl/stub-product';
import { createRelay, type Relay, type RelayTiming } from '../src/relay.ts';
import { createHarness, type Harness, PASSWORD } from './harness.ts';
import { createTopic, login, tryPublish } from './kafka.ts';

setDefaultTimeout(20_000);

let identity: Harness;
// One per test: a new consumer group reads a topic from the start.
let topic: string;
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
    const created = await createTopic();
    topic = created.topic;
    closers.push(created.drop);
});
afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    running = undefined;
    spy.mockRestore();
});

// Long sleeps and delays, so that nothing happens unless a test asks for it.
function startRelay(timing: Partial<RelayTiming> = {}, brokers = login('admin').brokers) {
    const relay = createRelay(
        identity.pool,
        { ...login('admin'), brokers, topic },
        { idleMs: 60_000, retryBaseMs: 60_000, retryMaxMs: 60_000, publishTimeoutMs: 2_000, ...timing },
    );
    closers.push(() => relay.stop());
    relay.start();
    running = relay;
    return relay;
}

/** The stub, reading the test topic as a new consumer group. */
async function readEvents() {
    const received: UserEvent[] = [];
    const groupId = `portl-test-${crypto.randomUUID()}`;
    const consumer = await consumeUserEvents({ ...login('admin'), groupId, topic }, (event) => {
        received.push(event);
    });
    closers.push(() => consumer.close());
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
    test('publishes a new user at once, keyed by user, and marks it sent', async () => {
        const received = await readEvents();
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
        const received = await readEvents();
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
        const received = await readEvents();
        startRelay();

        await eventually(() => expect(received.map((event) => event.userId)).toEqual([other.userId]));
        await Bun.sleep(200);
        expect(received).toHaveLength(1);
    });
});

describe('when Redpanda does not acknowledge', () => {
    test('keeps the event, backs off, and logs neither email nor password', async () => {
        // Nothing listens on port 1.
        startRelay({ retryBaseMs: 30_000 }, ['127.0.0.1:1']);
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
        expect(logs.join('\n')).not.toContain(login('admin').password);
    });

    test('publishes it once the broker is back', async () => {
        await identity.startSession('sign-up', email());
        await identity.pool.query(
            `update outbox set attempts = 3, "lastError" = 'Error', "nextAttemptAt" = now() - interval '1 second'`,
        );
        const received = await readEvents();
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

describe('broker permissions', () => {
    test('a product cannot publish user events', async () => {
        for (const idempotent of [true, false]) {
            const error = await tryPublish('stub', USER_EVENTS_TOPIC, idempotent);
            expect(error).toBeInstanceOf(Error);
            expect(Bun.inspect(error)).toMatch(/AUTHORIZATION_FAILED|authoriz/i);
        }
    });

    test('identity can publish only to its own topic', async () => {
        const error = await tryPublish('identity', topic, false);
        expect(Bun.inspect(error)).toMatch(/AUTHORIZATION_FAILED|authoriz/i);
    });

    test('a product cannot read as another product’s group', async () => {
        const attempt = consumeUserEvents({ ...login('stub'), groupId: 'topr' }, () => {});
        const outcome = await Promise.race([
            attempt.then(
                async (consumer) => {
                    await consumer.close();
                    return 'joined';
                },
                (error: Error) => Bun.inspect(error),
            ),
            Bun.sleep(8_000).then(() => 'timeout'),
        ]);
        expect(outcome).toMatch(/GROUP_AUTHORIZATION_FAILED|authoriz/i);
    });
});
