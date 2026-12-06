import { createEventsHandler, isKafkaEvent, type SelfManagedKafkaEvent } from './events.ts';

/** The parts of a function URL event (payload format 2.0) that the stub reads. */
export interface FunctionUrlEvent {
    rawPath: string;
    rawQueryString: string;
    headers: Record<string, string>;
    requestContext: { http: { method: string } };
    body?: string;
    isBase64Encoded: boolean;
}

export interface FunctionUrlResult {
    statusCode: number;
    headers: Record<string, string>;
    body: string;
}

export interface Echo {
    method: string;
    path: string;
    query: string;
    headers: Record<string, string>;
    body: string;
}

// Never the email or name.
const handleEvents = createEventsHandler((event) =>
    console.log(`[stub] ${event.type} ${event.eventId} for ${event.userId}`),
);

/**
 * The code to deploy as the stub Lambda. Echoes what a product receives through its function URL, and
 * logs the user events its event source mapping sends.
 */
export async function handler(event: FunctionUrlEvent): Promise<FunctionUrlResult>;
export async function handler(event: SelfManagedKafkaEvent): Promise<undefined>;
export async function handler(
    event: FunctionUrlEvent | SelfManagedKafkaEvent,
): Promise<FunctionUrlResult | undefined> {
    if (isKafkaEvent(event)) {
        await handleEvents(event);
        return;
    }
    // The signature headers can include the caller's AWS session token: never echo them.
    const headers = Object.fromEntries(
        Object.entries(event.headers).filter(
            ([name]) => name !== 'authorization' && !name.startsWith('x-amz-'),
        ),
    );
    const body = event.body ?? '';
    const echo: Echo = {
        method: event.requestContext.http.method,
        path: event.rawPath,
        query: event.rawQueryString,
        headers,
        body: event.isBase64Encoded ? Buffer.from(body, 'base64').toString() : body,
    };
    return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(echo) };
}
