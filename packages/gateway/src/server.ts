import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createRateLimiter } from './limits.ts';

const config = loadConfig();
const app = createApp(config, createRateLimiter());
const server = Bun.serve({
    port: config.port,
    fetch: app.fetch,
    development: false,
    // Heroku's router reuses a connection for up to 90s. If the gateway closed it first, that request would fail.
    idleTimeout: 95,
});

console.log(`[gateway] listening on port ${server.port}`);
