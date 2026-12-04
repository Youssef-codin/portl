import { createAuth } from './auth.ts';
import { loadConfig } from './config.ts';
import { createPool } from './db.ts';
import { activateKey, KeyRotationError, listKeys, replaceAllKeys, retireKeys, stageKey } from './keys.ts';
import { describeError } from './log.ts';

const config = loadConfig();
const pool = createPool(config.databaseUrl);
const auth = createAuth(config, pool);

const commands: Record<string, () => Promise<string>> = {
    status: async () => {
        const lines = (await listKeys(pool)).map(({ id, state, createdAt, secretVersion }) => {
            const since = state === 'staged' ? '' : ` since ${createdAt.toISOString()}`;
            const secret =
                secretVersion === undefined ? 'BETTER_AUTH_SECRET' : `secret version ${secretVersion}`;
            return `${id}  ${state}${since}, encrypted with ${secret}`;
        });
        return lines.join('\n') || 'No signing key yet';
    },
    stage: async () => `Staged ${await stageKey(auth, pool)}. Wait 11 minutes, then activate.`,
    activate: async () => `Signing with ${await activateKey(pool)}. Wait 16 minutes, then retire.`,
    retire: async () => `Removed ${(await retireKeys(pool)).join(', ')}`,
    emergency: async () =>
        `Signing with ${await replaceAllKeys(auth, pool)}; every other key is gone. Now restart the gateways.`,
};

try {
    const command = commands[process.argv[2] ?? ''];
    if (!command) throw new KeyRotationError(`Usage: keys-cli.ts ${Object.keys(commands).join('|')}`);
    console.log(await command());
} catch (error) {
    console.error(error instanceof KeyRotationError ? error.message : describeError(error));
    process.exitCode = 1;
} finally {
    await pool.end();
}
