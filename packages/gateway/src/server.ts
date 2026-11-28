import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createRateLimiter, createRedis } from './limits.ts';

const config = loadConfig();
const app = createApp(config, createRateLimiter(createRedis(config.redisUrl)));
const server = Bun.serve({
    port: config.port,
    fetch: app.fetch,
    development: false,
    // Bun's default of 10s would drop the client during a cold start; must exceed the upstream timeout.
    idleTimeout: 60,
});

console.log(`[gateway] listening on port ${server.port}`);
