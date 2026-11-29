import { Pool } from 'pg';
import { describeError } from './log.ts';

export function createPool(databaseUrl: string): Pool {
    const pool = new Pool({ connectionString: databaseUrl });
    // Neon closes idle connections; an unhandled 'error' event would end the process.
    pool.on('error', (error) => console.error(`[identity] idle connection: ${describeError(error)}`));
    return pool;
}
