import { sql } from 'kysely';
import type { Pool } from 'pg';
import { db } from './db.ts';
import { describeError } from './log.ts';

const NIGHTLY_HOUR_UTC = 3;

export function msUntilNightly(now: Date): number {
    const next = new Date(now);
    next.setUTCHours(NIGHTLY_HOUR_UTC, 0, 0, 0);
    if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
    return next.getTime() - now.getTime();
}

// Better Auth deletes an expired session only when someone presents it again.
export async function deleteExpiredSessions(pool: Pool): Promise<number> {
    const { numDeletedRows } = await db(pool)
        .deleteFrom('session')
        .where('expiresAt', '<', sql<Date>`now()`)
        .executeTakeFirst();
    return Number(numDeletedRows);
}

/** Runs at once, so that a server that was down overnight still catches up, and then nightly. */
export function startSessionCleanup(pool: Pool, delayMs = () => msUntilNightly(new Date())) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    async function run(): Promise<void> {
        try {
            const count = await deleteExpiredSessions(pool);
            if (count) console.log(`[identity] removed ${count} expired sessions`);
        } catch (error) {
            console.error(`[identity] session cleanup: ${describeError(error)}`);
        }
        if (!stopped) timer = setTimeout(start, delayMs());
    }

    let running: Promise<void>;
    function start(): void {
        running = run();
    }
    start();

    return {
        async stop(): Promise<void> {
            stopped = true;
            clearTimeout(timer);
            await running;
        },
    };
}
