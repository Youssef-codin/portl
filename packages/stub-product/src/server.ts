import { consumeUserEvents } from './events.ts';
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

const brokers = process.env.KAFKA_BROKERS?.split(',').filter(Boolean) ?? [];
if (brokers.length > 0) {
    const username = required('KAFKA_USERNAME');
    await consumeUserEvents(
        { brokers, username, password: required('KAFKA_PASSWORD'), groupId: username },
        // Never the email or name.
        (event) => console.log(`[stub] ${event.type} ${event.eventId} for ${event.userId}`),
    );
    console.log(`[stub] reading user events as ${username}`);
}
