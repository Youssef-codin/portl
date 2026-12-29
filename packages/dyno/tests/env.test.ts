import { describe, expect, test } from 'bun:test';
import { GATEWAY_VARIABLES, gatewayEnv, IDENTITY_VARIABLES, identityEnv } from '../src/env.ts';

const example = await Bun.file(new URL('../../../infra/production.env.example', import.meta.url)).text();
const listed = [...example.matchAll(/^([A-Z0-9_]+)=/gm)].map((match) => match[1] as string);

const all: Record<string, string> = { PORT: '5000', SOMETHING_ELSE: 'x' };
for (const name of [...GATEWAY_VARIABLES, ...IDENTITY_VARIABLES]) all[name] = `value of ${name}`;

describe('what each process in the dyno is given', () => {
    test('only the gateway gets the AWS key that invokes products', () => {
        expect(gatewayEnv(all)).toHaveProperty('AWS_SECRET_ACCESS_KEY');
        const names = Object.keys(identityEnv(all));
        expect(names.filter((name) => name.startsWith('AWS_'))).toEqual([]);
    });

    test('only identity gets the database, its secrets and the events key', () => {
        for (const name of [
            'DATABASE_URL',
            'BETTER_AUTH_SECRET',
            'BETTER_AUTH_SECRETS',
            'GOOGLE_CLIENT_SECRET',
            'EVENTS_AWS_ACCESS_KEY_ID',
            'EVENTS_AWS_SECRET_ACCESS_KEY',
        ]) {
            expect(identityEnv(all)).toHaveProperty(name);
            expect(gatewayEnv(all)).not.toHaveProperty(name);
        }
    });

    test('nothing unknown is passed on', () => {
        expect(gatewayEnv(all)).not.toHaveProperty('SOMETHING_ELSE');
        expect(identityEnv(all)).not.toHaveProperty('SOMETHING_ELSE');
    });

    test('the gateway listens on the port Heroku chose and finds identity', () => {
        const gateway = gatewayEnv(all);
        expect(gateway.GATEWAY_PORT).toBe('5000');
        expect(gateway.TRUST_PROXY).toBe('true');
        expect(gateway.IDENTITY_URL).toBe(`http://127.0.0.1:${identityEnv(all).IDENTITY_PORT}`);
    });

    test('the production example lists every variable either one reads', () => {
        const notConfigured = ['PATH', 'HOME', 'NODE_ENV', 'EVENTS_ENDPOINT'];
        const read = new Set([...GATEWAY_VARIABLES, ...IDENTITY_VARIABLES]);
        for (const name of notConfigured) read.delete(name);
        expect(listed.sort()).toEqual([...read].sort());
    });
});
