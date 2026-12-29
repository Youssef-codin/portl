import { USER_EVENTS_TOPIC, type UserEvent } from '@portl/auth-contract';
import { createEventsHandler, createLocalEvents } from '@portl/stub-product';
import type { RelayConfig } from '../src/config.ts';

const LOGIN = {
    topicArn: `arn:aws:sns:us-east-1:000000000000:${USER_EVENTS_TOPIC}`,
    accessKeyId: 'AKIDEVENTS',
    secretAccessKey: 'events-secret-access-key',
};

/** A stand-in for SNS and its queues, on a port of its own. */
export function startEvents(retryMs = 20) {
    const events = createLocalEvents({ ...LOGIN, retryMs });
    const requests: number[] = [];
    let refuse: ((body: string) => Response | undefined) | undefined;
    const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        development: false,
        async fetch(request) {
            const body = await request.clone().text();
            requests.push(new URLSearchParams(body).size);
            return refuse?.(body) ?? events.fetch(request);
        },
    });
    const relay: RelayConfig = { ...LOGIN, region: 'us-east-1', endpoint: `http://127.0.0.1:${server.port}` };
    return {
        relay,
        requests,
        /** Answers instead of SNS, unless it returns nothing. */
        refuseWith(answer: typeof refuse) {
            refuse = answer;
        },
        /** Reads events as a product would. */
        subscribe(handle: (event: UserEvent) => void | Promise<void>) {
            events.subscribe(createEventsHandler(handle));
        },
        async stop() {
            events.close();
            await server.stop(true);
        },
    };
}
