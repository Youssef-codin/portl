import { handler } from './handler.ts';
import { createLocalStub } from './local.ts';
import { createLocalEvents } from './local-events.ts';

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

const topicArn = process.env.EVENTS_TOPIC_ARN;
if (topicArn) {
    // What SNS, a queue and an event source mapping do for the deployed stub.
    const events = createLocalEvents({
        topicArn,
        accessKeyId: required('EVENTS_AWS_ACCESS_KEY_ID'),
        secretAccessKey: required('EVENTS_AWS_SECRET_ACCESS_KEY'),
    });
    events.subscribe(handler);
    const sns = Bun.serve({
        port: Number(process.env.STUB_EVENTS_PORT || 3003),
        hostname: process.env.STUB_HOST || '127.0.0.1',
        development: false,
        fetch: events.fetch,
    });
    console.log(`[stub] taking user events on port ${sns.port}, as SNS would`);
}
