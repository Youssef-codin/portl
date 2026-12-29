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

async function isUp(url: string): Promise<boolean> {
    const deadline = Date.now() + IDENTITY_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const request = fetch(url, { signal: AbortSignal.timeout(1_000) });
        const response = await request.catch(() => undefined);
        if (response) return true;
        await Bun.sleep(100);
    }
    return false;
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
const identityStopped = identity.exited.then(() => false);
const identityIsUp = await Promise.race([isUp(`${gatewayVariables.IDENTITY_URL}/`), identityStopped]);

if (identityIsUp && !stopping) {
    running.push(start('gateway', gatewayVariables));
    await Promise.race(running.map((child) => child.exited));
}

const failed = !stopping;
if (failed) {
    const reason = identityIsUp ? 'a process stopped' : 'identity did not start';
    console.error(`[dyno] ${reason}, so the dyno stops too`);
}
stopAll();
await Promise.all(running.map((child) => child.exited));
process.exit(failed ? 1 : 0);
