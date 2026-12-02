import { createAuth, migrate } from './auth.ts';
import { loadConfig } from './config.ts';
import { createPool } from './db.ts';

const config = loadConfig();
const pool = createPool(config.databaseUrl);
try {
    await migrate(createAuth(config, pool), pool);
    console.log('[identity] database is up to date');
} finally {
    await pool.end();
}
