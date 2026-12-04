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
    test("publishes only Caddy, and Redpanda's TLS listener for AWS", () => {
        const published = Object.keys(services).filter((name) => services[name]?.ports);
        expect(published).toEqual(['caddy', 'redpanda']);
        expect(services.redpanda?.ports).toEqual(['9093:9093']);
    });

    test('takes only TLS on the public Kafka listener', () => {
        const command = (services.redpanda as Service & { command: string[] }).command.join('\n');
        expect(command).toContain(
            '"name":"public","address":"0.0.0.0","port":9093,"authentication_method":"sasl"',
        );
        expect(command).toContain('redpanda.kafka_api_tls=[{"name":"public","enabled":true');
    });

    test('gives AWS keys to the gateways only', () => {
        const holders = Object.keys(services).filter((name) => 'AWS_SECRET_ACCESS_KEY' in env(name));
        expect(holders.sort()).toEqual(['gateway-1', 'gateway-2']);
    });

    test("gives identity's broker password to identity only, and the admin one to the broker", () => {
        const holders = (variable: string) =>
            Object.keys(services).filter((name) =>
                Object.values(env(name)).some((value) => value.includes(from(variable))),
            );
        expect(holders('REDPANDA_IDENTITY_PASSWORD').sort()).toEqual(['identity', 'redpanda-setup']);
        expect(holders('REDPANDA_ADMIN_PASSWORD').sort()).toEqual(['redpanda', 'redpanda-setup']);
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
