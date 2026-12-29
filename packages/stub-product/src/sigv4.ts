import { AwsV4Signer } from 'aws4fetch';

export interface StubCredentials {
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
}

const AUTHORIZATION =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/\d{8}\/([^/]+)\/([a-z0-9-]+)\/aws4_request, SignedHeaders=([a-z0-9;_-]+), Signature=[0-9a-f]{64}$/;
const MAX_SKEW_MS = 5 * 60_000;

// Local stand-in for the AWS_IAM check. It deliberately uses a different SigV4 library from the
// gateway, so that a mistake there is not repeated here.
export async function verifySigV4(
    request: Request,
    body: ArrayBuffer,
    credentials: StubCredentials,
    service: 'lambda' | 'sns' = 'lambda',
): Promise<boolean> {
    const authorization = request.headers.get('authorization') ?? '';
    const [, accessKeyId, region, signedFor, signedHeaders] = authorization.match(AUTHORIZATION) ?? [];
    if (accessKeyId !== credentials.accessKeyId || region !== credentials.region) return false;
    if (signedFor !== service || !signedHeaders) return false;
    // The signer below writes its own token over the received one, so the signature cannot show a change.
    const sessionToken = request.headers.get('x-amz-security-token');
    if (sessionToken !== (credentials.sessionToken ?? null)) return false;

    const date = request.headers.get('x-amz-date') ?? '';
    const time = Date.parse(date.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'));
    if (!(Math.abs(Date.now() - time) <= MAX_SKEW_MS)) return false;

    const claimedHash = request.headers.get('x-amz-content-sha256');
    const actualHash = new Bun.CryptoHasher('sha256').update(body).digest('hex');
    if (claimedHash !== null && claimedHash !== actualHash) return false;

    const headers = new Headers();
    for (const name of signedHeaders.split(';')) {
        if (name === 'host') continue;
        const value = request.headers.get(name);
        if (value === null) return false;
        headers.set(name, value);
    }
    const signer = new AwsV4Signer({
        ...credentials,
        service,
        method: request.method,
        url: request.url,
        headers,
        body,
        datetime: date,
        allHeaders: true,
    });
    return (await signer.authHeader()) === authorization;
}
