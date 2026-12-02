import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { migrate } from '../src/auth.ts';
import { migrateOutbox } from '../src/outbox.ts';
import { createHarness, type Harness, PASSWORD } from './harness.ts';

let identity: Harness;
let changes = 0;

beforeAll(async () => {
    identity = await createHarness({}, () => changes++);
});
afterAll(() => identity.close());

async function eventsFor(email: string) {
    const { rows } = await identity.pool.query(
        `select o.type, o."eventId", o."userId", o.email, o.username from outbox o
        join "user" u on u.id = o."userId" where u.email = $1 order by o."occurredAt"`,
        [email],
    );
    return rows;
}

async function count(table: 'user' | 'outbox'): Promise<number> {
    const { rows } = await identity.pool.query(`select count(*)::int as count from "${table}"`);
    return rows[0].count;
}

const signUp = (email: string) =>
    identity.call('/auth/sign-up/email', { body: { email, password: PASSWORD, name: 'sara' } });

async function quietly<T>(run: () => T | Promise<T>) {
    const spy = spyOn(console, 'error').mockImplementation(() => {});
    try {
        return { result: await run(), output: Bun.inspect(spy.mock.calls) };
    } finally {
        spy.mockRestore();
    }
}

async function withBrokenInserts(table: string, run: () => Response | Promise<Response>) {
    await identity.pool.query(`alter table "${table}" add constraint broken check (false) not valid`);
    try {
        return await quietly(run);
    } finally {
        await identity.pool.query(`alter table "${table}" drop constraint broken`);
    }
}

describe('user.created', () => {
    test('is written once for a new user, and signing in adds nothing', async () => {
        const before = changes;
        const { userId } = await identity.startSession('sign-up', 'created@example.com');
        await identity.startSession('sign-in', 'created@example.com');

        const events = await eventsFor('created@example.com');
        expect(events).toEqual([
            {
                type: 'user.created',
                eventId: expect.stringMatching(/^evt_[0-9a-f]{32}$/),
                userId,
                email: 'created@example.com',
                username: 'sara',
            },
        ]);
        expect(changes).toBe(before + 1);
    });

    test('is written once when the same email signs up concurrently', async () => {
        const before = await count('outbox');
        await quietly(() => Promise.all(Array.from({ length: 5 }, () => signUp('race@example.com'))));
        expect(await eventsFor('race@example.com')).toHaveLength(1);
        expect(await count('outbox')).toBe(before + 1);
    });

    test('cannot be written twice for one user', async () => {
        const { userId } = await identity.startSession('sign-up', 'twice@example.com');
        const again = identity.pool.query(
            `insert into outbox (type, "userId", email, username) values ('user.created', $1, 'x', 'x')`,
            [userId],
        );
        await expect(again).rejects.toThrow('outbox_one_created_per_user');
    });

    test('is not left behind by a sign-up that fails', async () => {
        const before = await count('outbox');
        const { result } = await withBrokenInserts('account', () => signUp('halfway@example.com'));
        expect(result.status).toBeGreaterThanOrEqual(400);
        expect(await count('outbox')).toBe(before);
    });

    test('takes the user with it when it cannot be written, without logging the row', async () => {
        const before = await count('user');
        const { result, output } = await withBrokenInserts('outbox', () => signUp('no-event@example.com'));
        expect(result.status).toBeGreaterThanOrEqual(400);
        expect(await count('user')).toBe(before);
        expect(output).toContain('23514');
        expect(output).not.toContain('no-event@example.com');
        expect(output).not.toContain(PASSWORD);
    });
});

describe('user.updated', () => {
    test('is written when the name or email changes', async () => {
        const session = await identity.startSession('sign-up', 'rename@example.com');
        const before = changes;
        const response = await identity.call('/auth/update-user', {
            headers: session.headers,
            body: { name: 'sara b' },
        });
        expect(response.status).toBe(200);
        expect(changes).toBe(before + 1);
        await identity.pool.query('update "user" set email = $2 where id = $1', [
            session.userId,
            'renamed@example.com',
        ]);

        const events = await eventsFor('renamed@example.com');
        expect(events.map(({ type, email, username }) => [type, email, username])).toEqual([
            ['user.created', 'rename@example.com', 'sara'],
            ['user.updated', 'rename@example.com', 'sara b'],
            ['user.updated', 'renamed@example.com', 'sara b'],
        ]);
    });

    test('is not written for a change no product can see', async () => {
        const { userId } = await identity.startSession('sign-up', 'unseen@example.com');
        await identity.pool.query(
            `update "user" set "emailVerified" = true, image = 'x', name = name, "updatedAt" = now()
            where id = $1`,
            [userId],
        );
        expect(await eventsFor('unseen@example.com')).toHaveLength(1);
    });
});

describe('migration', () => {
    test('gives every existing user one user.created when it first creates the outbox', async () => {
        await identity.startSession('sign-up', 'before-outbox@example.com');
        await identity.pool.query('drop table outbox');

        await migrateOutbox(identity.pool);

        expect(await count('outbox')).toBe(await count('user'));
        const { rows } = await identity.pool.query(
            `select u.email from "user" u left join outbox o on o."userId" = u.id and o.type = 'user.created'
            where o."occurredAt" is distinct from u."createdAt"`,
        );
        expect(rows).toEqual([]);
    });

    test('can run again without writing events', async () => {
        const { userId } = await identity.startSession('sign-up', 'pruned@example.com');
        // As if it had been sent and pruned.
        await identity.pool.query('delete from outbox where "userId" = $1', [userId]);
        const before = await count('outbox');

        await migrate(identity.auth, identity.pool);
        await migrate(identity.auth, identity.pool);

        expect(await count('outbox')).toBe(before);
        expect(await eventsFor('pruned@example.com')).toEqual([]);
    });

    test('does not deadlock with a user write in flight', async () => {
        const writer = await identity.pool.connect();
        try {
            await writer.query('begin');
            // What a write to "user" holds before its trigger reaches outbox.
            await writer.query('lock table "user" in row exclusive mode');
            const migration = migrateOutbox(identity.pool).then(
                () => 'migrated',
                (error: Error) => error.message,
            );
            for (;;) {
                const { rowCount } = await identity.pool.query(
                    `select from pg_stat_activity
                    where datname = current_database() and wait_event_type = 'Lock'`,
                );
                if (rowCount) break;
                await Bun.sleep(10);
            }
            await writer.query(
                `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
                values ('usr_inflight', 'sara', 'inflight@example.com', false, now(), now())`,
            );
            await writer.query('commit');

            expect(await migration).toBe('migrated');
            expect(await eventsFor('inflight@example.com')).toHaveLength(1);
        } finally {
            await writer.query('rollback');
            writer.release();
        }
    });
});
