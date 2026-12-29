import type { UserEvent } from '@portl/auth-contract';
import { sql } from 'kysely';
import type { Pool } from 'pg';
import { db } from './db.ts';

const now = sql<Date>`now()`;
const msFromNow = (ms: number) => sql<Date>`now() + ${ms} * interval '1 millisecond'`;

export type ClaimedEvent = UserEvent & { attempts: number };

/**
 * Takes each user's oldest unsent event, if it is due, without holding a transaction open while it is
 * published. A user's later events wait for it, so they reach SNS in order.
 *
 * A claimed event comes due again after `leaseMs`, in case the process dies while publishing it.
 */
export function claimDueEvents(pool: Pool, limit: number, leaseMs: number): Promise<ClaimedEvent[]> {
    return db(pool)
        .with('heads', (q) =>
            q
                .selectFrom('outbox')
                .distinctOn('userId')
                .select(['eventId', 'nextAttemptAt'])
                .where('sentAt', 'is', null)
                .orderBy('userId')
                .orderBy('occurredAt')
                .orderBy('eventId'),
        )
        .with(
            (cte) => cte('due').materialized(),
            (q) =>
                q
                    .selectFrom('outbox as o')
                    .innerJoin('heads as h', 'h.eventId', 'o.eventId')
                    .select('o.eventId')
                    .where('h.nextAttemptAt', '<=', now)
                    .orderBy('h.nextAttemptAt')
                    .limit(limit)
                    .forUpdate('o')
                    .skipLocked(),
        )
        .updateTable('outbox as o')
        .from('due')
        .set((eb) => ({ attempts: eb('o.attempts', '+', 1), nextAttemptAt: msFromNow(leaseMs) }))
        .whereRef('o.eventId', '=', 'due.eventId')
        .returning([
            'o.attempts',
            'o.eventId',
            'o.type',
            'o.userId',
            'o.email',
            'o.username',
            // As text: pg would make it a Date, which drops the microseconds.
            sql<string>`to_char(o."occurredAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
                'occurredAt',
            ),
        ])
        .execute();
}

export async function markSent(pool: Pool, eventId: string): Promise<void> {
    await db(pool)
        .updateTable('outbox')
        .set({ sentAt: now, lastError: null })
        .where('eventId', '=', eventId)
        .execute();
}

export async function scheduleRetry(
    pool: Pool,
    eventId: string,
    reason: string,
    delayMs: number,
): Promise<void> {
    await db(pool)
        .updateTable('outbox')
        .set({ nextAttemptAt: msFromNow(delayMs), lastError: reason })
        .where('eventId', '=', eventId)
        .where('sentAt', 'is', null)
        .execute();
}

export async function deleteSentEvents(pool: Pool, olderThanMs: number): Promise<void> {
    await db(pool).deleteFrom('outbox').where('sentAt', '<', msFromNow(-olderThanMs)).execute();
}

/** Negative if an event is overdue, undefined if none is waiting. */
export async function msUntilNextEvent(pool: Pool): Promise<number | undefined> {
    const msUntilDue = sql<number | null>`(extract(epoch from min("nextAttemptAt") - now()) * 1000)::float8`;
    const row = await db(pool)
        .selectFrom('outbox')
        .select(msUntilDue.as('ms'))
        .where('sentAt', 'is', null)
        .executeTakeFirst();
    return row?.ms ?? undefined;
}
