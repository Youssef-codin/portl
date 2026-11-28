import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { deleteExpiredSessions, msUntilNightly, startSessionCleanup } from '../src/cleanup.ts';
import { createHarness, type Harness } from './harness.ts';

let identity: Harness;

beforeAll(async () => {
    identity = await createHarness();
});
afterAll(() => identity.close());

const expire = (token: string) =>
    identity.pool.query(`update session set "expiresAt" = now() - interval '1 minute' where token = $1`, [
        token,
    ]);

const tokens = async () =>
    (await identity.pool.query<{ token: string }>('select token from session')).rows.map((row) => row.token);

describe('session cleanup', () => {
    test('removes expired sessions only', async () => {
        const old = await identity.startSession('sign-up', 'cleanup@example.com');
        const live = await identity.startSession('sign-in', 'cleanup@example.com');
        await expire(old.token);

        expect(await deleteExpiredSessions(identity.pool)).toBe(1);
        expect(await tokens()).toEqual([live.token]);
    });

    test('runs at once and then again', async () => {
        const first = await identity.startSession('sign-up', 'repeat@example.com');
        const second = await identity.startSession('sign-in', 'repeat@example.com');
        await expire(first.token);
        const log = spyOn(console, 'log').mockImplementation(() => {});
        const cleanup = startSessionCleanup(identity.pool, () => 20);
        try {
            const gone = async (token: string) => {
                const deadline = Date.now() + 3000;
                while ((await tokens()).includes(token) && Date.now() < deadline) await Bun.sleep(10);
                return !(await tokens()).includes(token);
            };
            expect(await gone(first.token)).toBe(true);
            await expire(second.token);
            expect(await gone(second.token)).toBe(true);
        } finally {
            await cleanup.stop();
            log.mockRestore();
        }
    });

    test.each([
        ['2026-11-29T00:00:00Z', 3],
        ['2026-11-29T03:00:00Z', 24],
        ['2026-11-29T04:00:00Z', 23],
    ])('waits from %s for %d hours', (now, hours) => {
        expect(msUntilNightly(new Date(now))).toBe(hours * 3_600_000);
    });
});
