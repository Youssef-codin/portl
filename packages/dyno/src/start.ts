import { constants, setPriority } from 'node:os';
import { gatewayEnv, identityEnv } from './env.ts';

// Runs identity and the gateway in one Heroku dyno. If either stops, so does the dyno, and Heroku starts a
// new one.

const IDENTITY_START_TIMEOUT_MS = 30_000;

if (!process.env.PORT) throw new Error('PORT is not set');

function start(name: 'gateway' | 'identity', env: Record<string, string | undefined>) {
    const cwd = new URL(`../../${name}/`, import.meta.url).pathname;
    return Bun.spawn(['bun', 'src/server.ts'], { cwd, env, stdio: ['ignore', 'inherit', 'inherit'] });
}

async function waitUntilUp(url: string): Promise<void> {
    const deadline = Date.now() + IDENTITY_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const response = await fetch(url).catch(() => undefined);
        if (response) return;
        await Bun.sleep(100);
    }
    console.error('[dyno] identity did not start in time');
}

const identity = start('identity', identityEnv(process.env));
// Spec: password hashing must not starve the gateway.
setPriority(identity.pid, constants.priority.PRIORITY_BELOW_NORMAL);
const running = [identity];

let stopping = false;
function stopAll(): void {
    stopping = true;
    for (const child of running) child.kill('SIGTERM');
}
process.once('SIGTERM', stopAll);
process.once('SIGINT', stopAll);

// Heroku holds requests until something listens on PORT, so the gateway starts once identity can answer.
// Any answer will do, and an unknown path does not wake the database.
const gatewayVariables = gatewayEnv(process.env);
await Promise.race([waitUntilUp(`${gatewayVariables.IDENTITY_URL}/`), identity.exited]);
if (!stopping && identity.exitCode === null) running.push(start('gateway', gatewayVariables));

await Promise.race(running.map((child) => child.exited));
const failed = !stopping;
if (failed) console.error('[dyno] a process stopped, so the dyno stops too');
stopAll();
await Promise.all(running.map((child) => child.exited));
process.exit(failed ? 1 : 0);
