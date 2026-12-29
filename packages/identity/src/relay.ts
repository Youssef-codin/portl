import { PublishBatchCommand, SNSClient } from '@aws-sdk/client-sns';
import type { UserEvent } from '@portl/auth-contract';
import { sql } from 'kysely';
import type { Pool } from 'pg';
import type { RelayConfig } from './config.ts';
import { db } from './db.ts';
import { describeError } from './log.ts';

export interface RelayTiming {
    /**
     * How long to sleep with nothing due. Long on purpose: every query keeps Neon's compute awake.
     * New events do not wait for it, because identity calls `wake`.
     */
    idleMs: number;
    /** How long SNS has to acknowledge a batch. */
    publishTimeoutMs: number;
    retryBaseMs: number;
    retryMaxMs: number;
    /** After a failure of the relay itself, such as an unreachable database. */
    errorRetryMs: number;
    batchSize: number;
    /** Spec: sent events are kept this long so they can be replayed. */
    keepSentMs: number;
    pruneEveryMs: number;
}

const DEFAULT_TIMING: RelayTiming = {
    idleMs: 15 * 60_000,
    publishTimeoutMs: 10_000,
    retryBaseMs: 5_000,
    retryMaxMs: 15 * 60_000,
    errorRetryMs: 30_000,
    batchSize: 100,
    keepSentMs: 7 * 24 * 60 * 60_000,
    pruneEveryMs: 60 * 60_000,
};

const MIN_SLEEP_MS = 100;

// SNS's limits for one PublishBatch. The size leaves room under 256 KiB for the ids.
const MAX_BATCH_EVENTS = 10;
const MAX_BATCH_BYTES = 250 * 1024;

const msFromNow = (ms: number) => sql<Date>`now() + ${ms} * interval '1 millisecond'`;

type Claimed = UserEvent & { attempts: number };

interface Message {
    eventId: string;
    userId: string;
    body: string;
}

function toMessage({ attempts: _, ...event }: Claimed): Message {
    // SNS refuses characters that XML cannot hold. JSON already escapes the others.
    const body = JSON.stringify(event).replace(/[\uFFFE\uFFFF]/g, (char) =>
        char === '\uFFFE' ? '\\ufffe' : '\\uffff',
    );
    return { eventId: event.eventId, userId: event.userId, body };
}

/** A message over the size limit gets a batch of its own, so that it fails alone. */
function toBatches(messages: Message[]): Message[][] {
    const batches: Message[][] = [];
    let bytes = 0;
    for (const message of messages) {
        const size = Buffer.byteLength(message.body);
        const batch = batches.at(-1);
        if (batch && batch.length < MAX_BATCH_EVENTS && bytes + size <= MAX_BATCH_BYTES) {
            batch.push(message);
            bytes += size;
        } else {
            batches.push([message]);
            bytes = size;
        }
    }
    return batches;
}

export function createRelay(pool: Pool, config: RelayConfig, timing: Partial<RelayTiming> = {}) {
    const t = { ...DEFAULT_TIMING, ...timing };
    // A claimed event comes due again after this, in case the process dies while publishing it.
    const leaseMs = t.publishTimeoutMs * 2;

    const sns = new SNSClient({
        region: config.region,
        endpoint: config.endpoint,
        credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
        // Retried by the outbox instead, which survives a restart.
        maxAttempts: 1,
    });

    /**
     * Takes each user's oldest unsent event, if it is due, without holding a transaction open while it is
     * published. A user's later events wait for it, so they reach SNS in order.
     */
    const claim = (): Promise<Claimed[]> =>
        db(pool)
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
                        .where('h.nextAttemptAt', '<=', sql<Date>`now()`)
                        .orderBy('h.nextAttemptAt')
                        .limit(t.batchSize)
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

    /** Adds each event that SNS did not acknowledge to `failures`, with the reason. */
    async function publish(batch: Message[], failures: Map<string, string>): Promise<void> {
        try {
            const { Successful = [], Failed = [] } = await sns.send(
                new PublishBatchCommand({
                    TopicArn: config.topicArn,
                    PublishBatchRequestEntries: batch.map(({ eventId, userId, body }) => ({
                        Id: eventId,
                        Message: body,
                        MessageGroupId: userId,
                        MessageDeduplicationId: eventId,
                    })),
                }),
                { abortSignal: AbortSignal.timeout(t.publishTimeoutMs) },
            );
            const sent = new Set(Successful.map((entry) => entry.Id));
            const codes = new Map(Failed.map((entry) => [entry.Id, entry.Code]));
            for (const { eventId } of batch) {
                if (!sent.has(eventId)) failures.set(eventId, codes.get(eventId) ?? 'NotAcknowledged');
            }
        } catch (error) {
            // The name and code only: a message can quote the events.
            const reason = describeError(error).split('\n')[0] as string;
            for (const { eventId } of batch) failures.set(eventId, reason);
        }
    }

    /** Returns how many events were attempted. */
    async function publishDue(): Promise<number> {
        const due = await claim();
        if (due.length === 0) return 0;
        const failures = new Map<string, string>();
        await Promise.all(toBatches(due.map(toMessage)).map((batch) => publish(batch, failures)));

        const sent = due.map((event) => event.eventId).filter((eventId) => !failures.has(eventId));
        if (sent.length > 0) {
            await db(pool)
                .updateTable('outbox')
                .set({ sentAt: sql<Date>`now()`, lastError: null })
                .where('eventId', 'in', sent)
                .execute();
        }
        // Doubles with each failed attempt, up to retryMaxMs. There is no last attempt.
        const delayMs = sql<number>`least(${t.retryBaseMs} * 2 ^ (attempts - 1), ${t.retryMaxMs})`;
        for (const [reason, failed] of Map.groupBy(failures.keys(), (id) => failures.get(id) as string)) {
            console.error(`[identity] publishing ${failed.length} event(s) failed: ${reason}`);
            await db(pool)
                .updateTable('outbox')
                .set({
                    nextAttemptAt: sql<Date>`now() + ${delayMs} * interval '1 millisecond'`,
                    lastError: reason,
                })
                .where('eventId', 'in', failed)
                .where('sentAt', 'is', null)
                .execute();
        }
        return due.length;
    }

    let prunedAt = 0;
    async function prune(): Promise<void> {
        if (Date.now() - prunedAt < t.pruneEveryMs) return;
        await db(pool)
            .deleteFrom('outbox')
            .where('sentAt', '<', sql<Date>`now() - ${t.keepSentMs} * interval '1 millisecond'`)
            .execute();
        prunedAt = Date.now();
    }

    async function msUntilDue(): Promise<number> {
        const row = await db(pool)
            .selectFrom('outbox')
            .select(
                sql<number | null>`(extract(epoch from min("nextAttemptAt") - now()) * 1000)::float8`.as(
                    'ms',
                ),
            )
            .where('sentAt', 'is', null)
            .executeTakeFirst();
        return Math.min(Math.max(row?.ms ?? t.idleMs, MIN_SLEEP_MS), t.idleMs);
    }

    let stopped = false;
    let wakes = 0;
    let resume: (() => void) | undefined;
    let loop: Promise<void> | undefined;

    function wake(): void {
        wakes++;
        resume?.();
    }

    function sleep(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const timer = setTimeout(done, ms);
            function done() {
                clearTimeout(timer);
                resume = undefined;
                resolve();
            }
            resume = done;
        });
    }

    async function run(): Promise<void> {
        while (!stopped) {
            const seen = wakes;
            let delayMs: number;
            try {
                await prune();
                const attempted = await publishDue();
                delayMs = attempted === t.batchSize ? 0 : await msUntilDue();
            } catch (error) {
                console.error(`[identity] relay: ${describeError(error)}`);
                delayMs = t.errorRetryMs;
            }
            // A wake during the pass may be for an event the pass did not see.
            if (!stopped && wakes === seen && delayMs > 0) await sleep(delayMs);
        }
    }

    return {
        start(): void {
            loop = run();
        },
        /** Looks for new events now instead of after the current sleep. */
        wake,
        /** Waits for a publish in flight. */
        async stop(): Promise<void> {
            stopped = true;
            wake();
            await loop;
            sns.destroy();
        },
    };
}

export type Relay = ReturnType<typeof createRelay>;
