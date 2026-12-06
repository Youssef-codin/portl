import type { UserEvent } from '@portl/auth-contract';
import { type Generated, Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { describeError } from './log.ts';

export function createPool(databaseUrl: string): Pool {
    const pool = new Pool({ connectionString: databaseUrl });
    // Neon closes idle connections; an unhandled 'error' event would end the process.
    pool.on('error', (error) => console.error(`[identity] idle connection: ${describeError(error)}`));
    return pool;
}

/** Only the tables and columns identity queries itself. Better Auth reads and writes the rest. */
export interface Database {
    session: { expiresAt: Date };
    jwks: { id: string; privateKey: string; createdAt: Date };
    outbox: {
        eventId: Generated<string>;
        type: UserEvent['type'];
        userId: string;
        email: string;
        username: string;
        occurredAt: Generated<Date>;
        attempts: Generated<number>;
        nextAttemptAt: Generated<Date>;
        sentAt: Date | null;
        lastError: string | null;
    };
}

const instances = new WeakMap<Pool, Kysely<Database>>();

/** Shares the pool, so callers keep passing a Pool and Better Auth keeps using the same connections. */
export function db(pool: Pool): Kysely<Database> {
    let instance = instances.get(pool);
    if (!instance) {
        instance = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
        instances.set(pool, instance);
    }
    return instance;
}
