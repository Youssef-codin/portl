import { createApp } from './app.ts';
import { createAuth } from './auth.ts';
import { loadConfig } from './config.ts';
import { createPool } from './db.ts';

const config = loadConfig();
const app = createApp(createAuth(config, createPool(config.databaseUrl)));
const server = Bun.serve({ port: config.port, fetch: app.fetch, development: false });

console.log(`[identity] listening on port ${server.port}`);
