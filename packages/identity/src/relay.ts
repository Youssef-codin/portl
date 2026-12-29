import type { Pool } from 'pg';
import type { RelayConfig } from './config.ts';
import { describeError } from './log.ts';
import {
    claimDueEvents,
    deleteSentEvents,
    markSent,
    msUntilNextEvent,
    scheduleRetry,
} from './outbox-queries.ts';
import { createPublisher } from './sns.ts';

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

export function createRelay(pool: Pool, config: RelayConfig, timing: Partial<RelayTiming> = {}) {
    const t = { ...DEFAULT_TIMING, ...timing };
    const publisher = createPublisher(config, t.publishTimeoutMs);

    /** Doubles with each failed attempt, up to retryMaxMs. There is no last attempt. */
    function retryDelayMs(attempts: number): number {
        return Math.min(t.retryBaseMs * 2 ** (attempts - 1), t.retryMaxMs);
    }

    /** Returns how many events were attempted. */
    async function publishDue(): Promise<number> {
        const events = await claimDueEvents(pool, t.batchSize, t.publishTimeoutMs * 2);
        if (events.length === 0) return 0;

        const reasons: string[] = [];
        const results = await publisher.publish(events);
        for (const { event, error } of results) {
            if (error === undefined) {
                await markSent(pool, event.eventId);
            } else {
                await scheduleRetry(pool, event.eventId, error, retryDelayMs(event.attempts));
                reasons.push(error);
            }
        }

        if (reasons.length > 0) {
            console.error(`[identity] publishing ${reasons.length} event(s) failed: ${reasons[0]}`);
        }
        return events.length;
    }

    let prunedAt = 0;
    async function prune(): Promise<void> {
        if (Date.now() - prunedAt < t.pruneEveryMs) return;
        await deleteSentEvents(pool, t.keepSentMs);
        prunedAt = Date.now();
    }

    async function msUntilNextPass(): Promise<number> {
        const ms = (await msUntilNextEvent(pool)) ?? t.idleMs;
        return Math.min(Math.max(ms, MIN_SLEEP_MS), t.idleMs);
    }

    /** Returns how long to sleep. */
    async function pass(): Promise<number> {
        try {
            await prune();
            const attempted = await publishDue();
            const mayHaveMore = attempted === t.batchSize;
            return mayHaveMore ? 0 : await msUntilNextPass();
        } catch (error) {
            console.error(`[identity] relay: ${describeError(error)}`);
            return t.errorRetryMs;
        }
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
            const delayMs = await pass();
            // A wake during the pass may be for an event the pass did not see.
            const woken = wakes !== seen;
            if (!stopped && !woken && delayMs > 0) await sleep(delayMs);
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
            publisher.close();
        },
    };
}

export type Relay = ReturnType<typeof createRelay>;
