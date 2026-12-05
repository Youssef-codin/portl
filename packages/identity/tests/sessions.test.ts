import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHarness, type Harness, ORIGIN, PASSWORD } from './harness.ts';

const APP_ORIGIN = 'https://app.example.com';

let identity: Harness;

beforeAll(async () => {
    identity = await createHarness({ trustedOrigins: [APP_ORIGIN] });
});
afterAll(() => identity.close());

async function tokenStatus(headers: Record<string, string>) {
    return (await identity.call('/auth/token', { headers })).status;
}

async function listSessions(headers: Record<string, string>) {
    const response = await identity.call('/auth/list-sessions', { headers });
    return (await response.json()) as { token: string; expiresAt: string }[];
}

describe('accounts', () => {
    test('allows one account per email, whatever its case', async () => {
        await identity.startSession('sign-up', 'once@example.com');
        const response = await identity.call('/auth/sign-up/email', {
            body: { email: 'Once@Example.com', password: PASSWORD, name: 'twin' },
        });
        expect(response.status).toBe(422);
        const { rows } = await identity.pool.query('select id from "user" where email = $1', [
            'once@example.com',
        ]);
        expect(rows).toHaveLength(1);
    });

    test('ignores an id or verified flag sent by the client', async () => {
        const response = await identity.call('/auth/sign-up/email', {
            body: {
                email: 'claim@example.com',
                password: PASSWORD,
                name: 'claim',
                id: 'usr_chosen',
                emailVerified: true,
            },
        });
        expect(response.status).toBe(200);
        const { rows } = await identity.pool.query(
            'select id, "emailVerified" from "user" where email = $1',
            ['claim@example.com'],
        );
        expect(rows[0].id).not.toBe('usr_chosen');
        expect(rows[0].emailVerified).toBe(false);
    });

    test('rejects a wrong password', async () => {
        await identity.startSession('sign-up', 'wrong@example.com');
        const response = await identity.call('/auth/sign-in/email', {
            body: { email: 'wrong@example.com', password: 'not the password' },
        });
        expect(response.status).toBe(401);
    });
});

describe('sessions', () => {
    test('lasts about a week', async () => {
        const session = await identity.startSession('sign-up', 'week@example.com');
        const [row] = await listSessions(session.headers);
        const days = (new Date(row?.expiresAt ?? 0).getTime() - Date.now()) / 86_400_000;
        expect(days).toBeGreaterThan(6.9);
        expect(days).toBeLessThanOrEqual(7);
    });

    test('logging out on one device leaves the other alone', async () => {
        const phone = await identity.startSession('sign-up', 'devices@example.com');
        const laptop = await identity.startSession('sign-in', 'devices@example.com');
        expect(await listSessions(phone.headers)).toHaveLength(2);

        const out = await identity.call('/auth/sign-out', { headers: phone.headers, body: {} });
        expect(out.status).toBe(200);
        expect(await tokenStatus(phone.headers)).toBe(401);
        expect(await tokenStatus(laptop.headers)).toBe(200);
        expect(await listSessions(laptop.headers)).toHaveLength(1);
    });

    test('can revoke one, all but the current one, or all', async () => {
        const first = await identity.startSession('sign-up', 'revoke@example.com');
        const second = await identity.startSession('sign-in', 'revoke@example.com');
        const third = await identity.startSession('sign-in', 'revoke@example.com');
        const post = (path: string, body: object) => identity.call(path, { headers: first.headers, body });

        expect((await post('/auth/revoke-session', { token: second.token })).status).toBe(200);
        expect(await tokenStatus(second.headers)).toBe(401);
        expect(await tokenStatus(third.headers)).toBe(200);

        expect((await post('/auth/revoke-other-sessions', {})).status).toBe(200);
        expect(await tokenStatus(third.headers)).toBe(401);
        expect(await tokenStatus(first.headers)).toBe(200);

        expect((await post('/auth/revoke-sessions', {})).status).toBe(200);
        expect(await tokenStatus(first.headers)).toBe(401);
    });
});

// A response body may hold the raw session token, which page scripts can read. Only the signed cookie counts.
describe('a raw session token', () => {
    test('is not accepted as a bearer token or as a cookie', async () => {
        const session = await identity.startSession('sign-up', 'raw@example.com');
        const name = session.headers.cookie.split('=')[0];
        expect(await tokenStatus(session.headers)).toBe(200);
        expect(await tokenStatus({ authorization: `Bearer ${session.token}` })).toBe(401);
        expect(await tokenStatus({ cookie: `${name}=${session.token}` })).toBe(401);
    });

    test('is not handed out in a set-auth-token header', async () => {
        await identity.startSession('sign-up', 'header@example.com');
        const response = await identity.call('/auth/sign-in/email', {
            body: { email: 'header@example.com', password: PASSWORD },
        });
        expect(response.headers.has('set-auth-token')).toBe(false);
    });
});

describe('web cookie', () => {
    async function signUp(email: string) {
        const response = await identity.call('/auth/sign-up/email', {
            headers: { origin: APP_ORIGIN },
            body: { email, password: PASSWORD, name: 'web' },
        });
        const setCookie = response.headers.get('set-cookie') ?? '';
        return { setCookie, cookie: setCookie.split(';')[0] ?? '' };
    }

    test('is httpOnly and is enough to get a token', async () => {
        const { setCookie, cookie } = await signUp('web@example.com');
        expect(setCookie).toContain('HttpOnly');
        expect(setCookie).toContain('SameSite=Lax');
        expect(await tokenStatus({ cookie })).toBe(200);
    });

    test('cannot be used to change anything from an untrusted origin', async () => {
        const { cookie } = await signUp('csrf@example.com');
        const open = (origin: string) =>
            identity.call('/auth/open-product', {
                headers: { cookie, origin },
                body: { product: 'blndr' },
            });

        expect((await open('https://evil.example.com')).status).toBe(403);
        expect((await open(APP_ORIGIN)).status).toBe(200);
        expect((await open(ORIGIN)).status).toBe(200);
    });
});
