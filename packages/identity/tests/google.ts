import { exportJWK, generateKeyPair, SignJWT } from 'jose';

// Stands in for Google's two endpoints that identity calls, so that Better Auth's own Google provider runs
// unchanged. Nothing here was checked against Google itself.
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

export const GOOGLE = {
    clientIds: ['web-client.apps.googleusercontent.com', 'ios-client.apps.googleusercontent.com'],
    clientSecret: 'google-test-client-secret',
};

export interface GoogleUser {
    sub: string;
    email: string;
    name?: string;
    email_verified?: boolean;
}

export async function fakeGoogle() {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const other = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'google-test', alg: 'RS256' };
    const codes = new Map<string, string>();
    const exchanges: URLSearchParams[] = [];

    function idToken(
        user: GoogleUser,
        {
            audience = GOOGLE.clientIds[0] as string,
            issuer = 'https://accounts.google.com',
            expiresAt = '5m',
            forged = false,
        } = {},
    ) {
        return new SignJWT({ name: 'Sara G', email_verified: true, ...user })
            .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
            .setIssuer(issuer)
            .setAudience(audience)
            .setIssuedAt()
            .setExpirationTime(expiresAt)
            .sign(forged ? other.privateKey : privateKey);
    }

    /** What Google would put in the redirect back after this user agreed. */
    async function authorize(user: GoogleUser): Promise<string> {
        const code = `google-code-${crypto.randomUUID()}`;
        codes.set(code, await idToken(user));
        return code;
    }

    const real = globalThis.fetch;
    const fake = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === CERTS_URL) return Response.json({ keys: [jwk] });
        if (url !== TOKEN_URL) return real(input, init);

        const body = new URLSearchParams(await new Request(url, init).text());
        exchanges.push(body);
        const id_token = codes.get(body.get('code') ?? '');
        if (!id_token) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        return Response.json({
            access_token: 'google-access-token',
            refresh_token: 'google-refresh-token',
            id_token,
            token_type: 'Bearer',
            expires_in: 3600,
        });
    };
    globalThis.fetch = Object.assign(fake, { preconnect: real.preconnect });

    return {
        idToken,
        authorize,
        exchanges,
        restore: () => {
            globalThis.fetch = real;
        },
    };
}

export type FakeGoogle = Awaited<ReturnType<typeof fakeGoogle>>;
