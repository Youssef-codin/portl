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
        expect(Object.keys(services).filter((name) => services[name]?.ports)).toEqual(['caddy']);
    });

    test('gives the AWS key that invokes products to the gateway only', () => {
        const holders = Object.keys(services).filter((name) => 'AWS_SECRET_ACCESS_KEY' in env(name));
        expect(holders.sort()).toEqual(['gateway']);
    });

    test("gives the events key to identity only, under names the gateway's cannot be mistaken for", () => {
        const holders = Object.keys(services).filter((name) =>
            Object.values(env(name)).some((value) => value.includes(from('EVENTS_AWS_SECRET_ACCESS_KEY'))),
        );
        expect(holders).toEqual(['identity']);
        expect(env('identity').EVENTS_AWS_SECRET_ACCESS_KEY).toBe(from('EVENTS_AWS_SECRET_ACCESS_KEY'));
        const gatewayKey = from('AWS_SECRET_ACCESS_KEY');
        expect(Object.values(env('identity'))).not.toContain(gatewayKey);
    });

    test('gives the gateway no database or auth secret', () => {
        for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'BETTER_AUTH_SECRETS']) {
            expect(env('gateway')).not.toHaveProperty(name);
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
