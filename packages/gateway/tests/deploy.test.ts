import { describe, expect, test } from 'bun:test';

// What compose.yaml hands each service on a server, where compose.override.yaml is left out.
const read = (path: string) => Bun.file(new URL(`../../../${path}`, import.meta.url)).text();
const source = await read('compose.yaml');

interface Service {
    environment?: Record<string, string>;
    ports?: string[];
}
const { services } = Bun.YAML.parse(source) as { services: Record<string, Service> };
const env = (name: string) => services[name]?.environment ?? {};
/** How compose.yaml reads a variable of the same or another name. */
const from = (variable: string) => `\${${variable}:-}`;

describe('compose.yaml', () => {
    test('publishes only Caddy', () => {
        const published = Object.keys(services).filter((name) => services[name]?.ports);
        expect(published).toEqual(['caddy']);
    });

    test('gives AWS keys to the gateways and the relay only, from separate IAM users', () => {
        const holders = Object.keys(services).filter((name) => 'AWS_SECRET_ACCESS_KEY' in env(name));
        expect(holders.sort()).toEqual(['gateway-1', 'gateway-2', 'identity']);
        for (const gateway of ['gateway-1', 'gateway-2']) {
            expect(env(gateway).AWS_ACCESS_KEY_ID).toBe(from('AWS_ACCESS_KEY_ID'));
            expect(env(gateway).AWS_SECRET_ACCESS_KEY).toBe(from('AWS_SECRET_ACCESS_KEY'));
        }
        expect(env('identity').AWS_ACCESS_KEY_ID).toBe(from('RELAY_AWS_ACCESS_KEY_ID'));
        expect(env('identity').AWS_SECRET_ACCESS_KEY).toBe(from('RELAY_AWS_SECRET_ACCESS_KEY'));
        expect(env('identity')).not.toHaveProperty('AWS_SESSION_TOKEN');
    });

    test('gives a gateway no database or auth secret', () => {
        for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'BETTER_AUTH_SECRETS']) {
            expect(env('gateway-1')).not.toHaveProperty(name);
            expect(env('gateway-2')).not.toHaveProperty(name);
        }
    });

    test('reads exactly the variables that the server .env example lists', async () => {
        const used = [...source.matchAll(/\$\{([A-Z0-9_]+)/g)].map((match) => match[1] as string);
        const example = await read('infra/production.env.example');
        const listed = [...example.matchAll(/^([A-Z0-9_]+)=/gm)].map((match) => match[1] as string);
        // COMPOSE_FILE is read by Compose itself.
        expect(listed.sort()).toEqual(['COMPOSE_FILE', ...new Set(used)].sort());
    });
});
