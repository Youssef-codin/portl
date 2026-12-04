import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { decodeJwt } from 'jose';
import { type FakeGoogle, fakeGoogle, GOOGLE, type GoogleUser } from './google.ts';
import { BASE_URL, cookieOf, createHarness, type Harness, ORIGIN, PASSWORD } from './harness.ts';

const APP_ORIGIN = 'https://app.example.com';
const CALLBACK = `${APP_ORIGIN}/signed-in`;
const ERROR_PAGE = `${APP_ORIGIN}/failed`;

let identity: Harness;
let google: FakeGoogle;
let output: string[];
const spies: { mockRestore(): void }[] = [];

beforeAll(async () => {
    google = await fakeGoogle();
    identity = await createHarness({ google: GOOGLE, trustedOrigins: [APP_ORIGIN] });
});
afterAll(async () => {
    google.restore();
    await identity.close();
});
beforeEach(() => {
    output = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        spies.push(spyOn(console, method).mockImplementation((...args) => output.push(Bun.inspect(args))));
    }
});
afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
});

const cookies = (response: Response) =>
    response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(';')[0])
        .join('; ');

/** Up to where the browser leaves for Google. */
async function startRedirect() {
    const response = await identity.call('/auth/sign-in/social', {
        headers: { origin: APP_ORIGIN },
        body: { provider: 'google', callbackURL: CALLBACK, errorCallbackURL: ERROR_PAGE },
    });
    expect(response.status).toBe(200);
    const url = new URL(((await response.json()) as { url: string }).url);
    return { url, cookie: cookies(response), state: url.searchParams.get('state') as string };
}

const callback = (code: string, state: string, cookie: string) =>
    identity.call(`/auth/callback/google?${new URLSearchParams({ code, state })}`, { headers: { cookie } });

async function webSignIn(user: GoogleUser) {
    const { cookie, state } = await startRedirect();
    return callback(await google.authorize(user), state, cookie);
}

const idTokenSignIn = (token: string, headers: Record<string, string> = {}) =>
    identity.call('/auth/sign-in/social', { headers, body: { provider: 'google', idToken: { token } } });

async function claims(headers: Record<string, string>) {
    const response = await identity.call('/auth/token', { headers });
    expect(response.status).toBe(200);
    return decodeJwt(((await response.json()) as { token: string }).token);
}

async function users(email: string) {
    const { rows } = await identity.pool.query<{ id: string; emailVerified: boolean }>(
        'select id, "emailVerified" from "user" where email = $1',
        [email],
    );
    return rows;
}

async function accounts(email: string) {
    const { rows } = await identity.pool.query(
        `select a."providerId", a."accessToken", a."refreshToken", a."idToken"
        from account a join "user" u on u.id = a."userId" where u.email = $1 order by a."providerId"`,
        [email],
    );
    return rows;
}

const createdEvents = async (userId: string) =>
    (
        await identity.pool.query(`select 1 from outbox where "userId" = $1 and type = 'user.created'`, [
            userId,
        ])
    ).rowCount;

const NOTHING_KEPT = { accessToken: null, refreshToken: null, idToken: null };

describe('Google login on the web', () => {
    test('sends the browser to Google with the public callback URL', async () => {
        const { url } = await startRedirect();
        expect(url.origin).toBe('https://accounts.google.com');
        expect(url.searchParams.get('client_id')).toBe(GOOGLE.clientIds[0] as string);
        expect(url.searchParams.get('redirect_uri')).toBe(`${BASE_URL}/callback/google`);
        expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    });

    test('creates one verified user with one event, and signs the same one in again', async () => {
        const sara = { sub: 'g-web', email: 'web@gmail.example' };
        const response = await webSignIn(sara);
        expect(response.status).toBe(302);
        expect(response.headers.get('location')).toBe(CALLBACK);
        expect(google.exchanges.at(-1)?.get('code_verifier')).toBeString();

        const [user] = await users(sara.email);
        expect(user?.id).toStartWith('usr_');
        const token = await claims({ cookie: cookies(response) });
        expect(token).toMatchObject({ sub: user?.id, email_verified: true, aud: [] });

        expect((await webSignIn(sara)).headers.get('location')).toBe(CALLBACK);
        expect(await users(sara.email)).toHaveLength(1);
        expect(await createdEvents(user?.id as string)).toBe(1);
        expect(await accounts(sara.email)).toEqual([{ providerId: 'google', ...NOTHING_KEPT }]);
    });

    test('needs the state cookie of the browser that started', async () => {
        const { state } = await startRedirect();
        const code = await google.authorize({ sub: 'g-csrf', email: 'csrf@gmail.example' });
        const response = await callback(code, state, '');
        expect(response.status).toBe(302);
        expect(response.headers.get('location')).toContain('error=state_mismatch');
        expect(await users('csrf@gmail.example')).toEqual([]);
    });

    test('only returns to a trusted origin', async () => {
        const response = await identity.call('/auth/sign-in/social', {
            headers: { origin: APP_ORIGIN },
            body: { provider: 'google', callbackURL: 'https://evil.example.com/' },
        });
        expect(response.status).toBe(403);
    });

    test('logs no code or secret when Google refuses the code', async () => {
        const { cookie, state } = await startRedirect();
        const response = await callback('unknown-code-from-attacker', state, cookie);
        expect(response.headers.get('location')).toStartWith(`${ERROR_PAGE}?error=invalid_code`);
        expect(output.join('\n')).not.toContain('unknown-code-from-attacker');
        expect(output.join('\n')).not.toContain(GOOGLE.clientSecret);
    });

    test('logs no token or row when the account cannot be written', async () => {
        await identity.pool.query('alter table account add constraint broken check (false) not valid');
        try {
            const response = await webSignIn({ sub: 'g-broken', email: 'broken@gmail.example' });
            expect(response.headers.get('location')).toContain('error=');
        } finally {
            await identity.pool.query('alter table account drop constraint broken');
        }
        const logged = output.join('\n');
        expect(logged).toContain('23514');
        for (const secret of [
            'google-access',
            'google-refresh',
            'google-code',
            'eyJ',
            'Failing row',
            'broken@',
        ]) {
            expect(logged).not.toContain(secret);
        }
        expect(await users('broken@gmail.example')).toEqual([]);
    });
});

describe('Google login with an ID token', () => {
    test('swaps an ID token for any of the client ids for a session', async () => {
        const token = await google.idToken(
            { sub: 'g-ios', email: 'ios@gmail.example' },
            { audience: GOOGLE.clientIds[1] },
        );
        const response = await idTokenSignIn(token);
        expect(response.status).toBe(200);
        const session = (await response.json()) as { user: { id: string } };

        const headers = { cookie: cookieOf(response) };
        expect(await claims(headers)).toMatchObject({ sub: session.user.id, email_verified: true });
        expect(await createdEvents(session.user.id)).toBe(1);
        expect(await accounts('ios@gmail.example')).toEqual([{ providerId: 'google', ...NOTHING_KEPT }]);
    });

    test.each([
        ['for another app', { audience: 'someone-else.apps.googleusercontent.com' }],
        ['from another issuer', { issuer: 'https://accounts.evil.example' }],
        ['that has expired', { expiresAt: '-5m' }],
        ['not signed by Google', { forged: true }],
    ])('refuses an ID token %s, without logging it', async (_, options) => {
        const token = await google.idToken({ sub: 'g-bad', email: 'bad@gmail.example' }, options);
        expect((await idTokenSignIn(token)).status).toBe(401);
        expect(await users('bad@gmail.example')).toEqual([]);
        expect(output.join('\n')).not.toContain(token);
    });

    test('reports an address Google has not verified as unverified', async () => {
        const token = await google.idToken({ sub: 'g-un', email: 'un@other.example', email_verified: false });
        const cookie = cookieOf(await idTokenSignIn(token));
        expect((await claims({ cookie })).email_verified).toBe(false);
    });
});

describe('Google and password accounts', () => {
    // Anyone can sign up with an address they do not own, so the password account may be an impostor's.
    test('does not join a Google sign-in to a password account with the same email', async () => {
        const squatter = await identity.startSession('sign-up', 'victim@gmail.example');
        const victim = { sub: 'g-victim', email: 'victim@gmail.example' };

        expect((await idTokenSignIn(await google.idToken(victim))).status).toBe(401);
        const web = await webSignIn(victim);
        expect(web.headers.get('location')).toContain('error=account_not_linked');
        expect(cookies(web)).not.toContain('session_token=');

        expect((await accounts(victim.email)).map((row) => row.providerId)).toEqual(['credential']);
        expect(await claims(squatter.headers)).toMatchObject({ email_verified: false });
    });

    test('lets the signed-in owner add Google, which then verifies the email', async () => {
        const owner = await identity.startSession('sign-up', 'owner@gmail.example');
        const link = async (user: GoogleUser) =>
            identity.call('/auth/link-social', {
                headers: owner.headers,
                body: { provider: 'google', idToken: { token: await google.idToken(user) } },
            });

        expect((await link({ sub: 'g-else', email: 'else@gmail.example' })).status).toBeGreaterThan(399);
        expect((await link({ sub: 'g-owner', email: 'owner@gmail.example' })).status).toBe(200);

        const response = await idTokenSignIn(
            await google.idToken({ sub: 'g-owner', email: 'owner@gmail.example' }),
        );
        expect(response.status).toBe(200);
        expect(((await response.json()) as { user: { id: string } }).user.id).toBe(owner.userId);
        expect((await claims(owner.headers)).email_verified).toBe(true);
        expect(await createdEvents(owner.userId)).toBe(1);
        expect(await accounts('owner@gmail.example')).toMatchObject([
            { providerId: 'credential' },
            { providerId: 'google', ...NOTHING_KEPT },
        ]);
    });

    test('does not let a password sign-up take the address of a Google user', async () => {
        await idTokenSignIn(await google.idToken({ sub: 'g-first', email: 'first@gmail.example' }));
        const response = await identity.call('/auth/sign-up/email', {
            headers: { origin: ORIGIN },
            body: { email: 'first@gmail.example', password: PASSWORD, name: 'late' },
        });
        expect(response.status).toBe(422);
    });
});

describe('without Google credentials', () => {
    test('there is no Google login', async () => {
        const off = identity.start({ google: undefined });
        const response = await off.call('/auth/sign-in/social', { body: { provider: 'google' } });
        expect(response.status).toBe(404);
    });

    test.each(['/auth/get-access-token', '/auth/refresh-token', '/auth/account-info'])(
        'and %s is never served',
        async (path) => {
            expect((await identity.call(path, { body: { providerId: 'google' } })).status).toBe(404);
        },
    );
});
