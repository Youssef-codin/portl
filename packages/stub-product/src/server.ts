import { createLocalStub } from './local.ts';

function required(name: string): string {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
}

const server = Bun.serve({
    port: Number(process.env.STUB_PORT || 3002),
    hostname: process.env.STUB_HOST || '127.0.0.1',
    development: false,
    fetch: createLocalStub({
        region: required('AWS_REGION'),
        accessKeyId: required('AWS_ACCESS_KEY_ID'),
        secretAccessKey: required('AWS_SECRET_ACCESS_KEY'),
        sessionToken: process.env.AWS_SESSION_TOKEN || undefined,
    }),
});

console.log(`[stub] listening on port ${server.port}`);
