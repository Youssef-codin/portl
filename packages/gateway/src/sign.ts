import { Hash } from '@smithy/hash-node';
import { SignatureV4 } from '@smithy/signature-v4';

export interface AwsCredentials {
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
}

// The rest go unsigned (AWS allows it), so a client header that is re-spaced or re-encoded on the way
// cannot break the signature.
const SIGNED_IF_PRESENT = ['content-type', 'x-user-id', 'x-email-verified', 'x-request-id', 'x-access-token'];

const encode = (value: string) =>
    encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function createSigner({ region, ...credentials }: AwsCredentials) {
    const signer = new SignatureV4({
        service: 'lambda',
        region,
        credentials,
        sha256: Hash.bind(null, 'sha256'),
    });

    /** Adds the signature to `headers` and returns the exact URL that was signed. */
    return async (
        method: string,
        target: URL,
        headers: Headers,
        body: ArrayBuffer | undefined,
    ): Promise<string> => {
        // Re-encoded so that what is sent and what is signed cannot differ, e.g. over `+`.
        const query: Record<string, string[]> = Object.create(null);
        const pairs: string[] = [];
        for (const [name, value] of target.searchParams) {
            if (!name) continue;
            query[name] ??= [];
            query[name].push(value);
            pairs.push(`${encode(name)}=${encode(value)}`);
        }

        const toSign: Record<string, string> = { host: target.host };
        for (const name of SIGNED_IF_PRESENT) {
            const value = headers.get(name);
            if (value !== null) toSign[name] = value;
        }
        const signed = await signer.sign({
            method,
            protocol: target.protocol,
            hostname: target.hostname,
            path: target.pathname,
            query,
            headers: toSign,
            body,
        });
        for (const [name, value] of Object.entries(signed.headers)) {
            if (name !== 'host') headers.set(name, value);
        }

        const search = pairs.length ? `?${pairs.join('&')}` : '';
        return `${target.origin}${target.pathname}${search}`;
    };
}
