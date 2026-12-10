import { createApp } from './app.ts';
import { createAuth } from './auth.ts';
import { startSessionCleanup } from './cleanup.ts';
import { loadConfig } from './config.ts';
import { createPool } from './db.ts';
import { createRelay } from './relay.ts';

const config = loadConfig();
const pool = createPool(config.databaseUrl);
const relay = config.relay && createRelay(pool, config.relay);
const app = createApp(createAuth(config, pool, relay?.wake), config);
const server = Bun.serve({ port: config.port, fetch: app.fetch, development: false });

console.log(`[identity] listening on port ${server.port}`);
relay?.start();
startSessionCleanup(pool);
console.log(`[identity] Google login is ${config.google ? 'on' : 'off'}`);
console.log(
    relay
        ? `[identity] publishing user events to ${config.relay?.brokers.join(', ')}`
        : '[identity] KAFKA_BROKERS is not set: user events stay in the outbox',
);
