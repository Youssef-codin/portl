import type { UserEvent } from '@portl/auth-contract';

/** One message in a batch from an SQS event source mapping. */
export interface SqsRecord {
    messageId: string;
    receiptHandle: string;
    /** A `UserEvent` as JSON: the queue's subscription has raw message delivery on. */
    body: string;
    attributes: Record<string, string>;
    messageAttributes: Record<string, unknown>;
    md5OfBody: string;
    eventSource: 'aws:sqs';
    eventSourceARN: string;
    awsRegion: string;
}

/** What Lambda is invoked with by an SQS event source mapping. */
export interface SqsEvent {
    Records: SqsRecord[];
}

/** The messages to deliver again. Needs `ReportBatchItemFailures` on the event source mapping. */
export interface SqsBatchResponse {
    batchItemFailures: { itemIdentifier: string }[];
}

export function isSqsEvent(event: unknown): event is SqsEvent {
    const records = (event as { Records?: { eventSource?: unknown }[] } | null)?.Records;
    return Array.isArray(records) && records[0]?.eventSource === 'aws:sqs';
}

/**
 * A product's handler for its event source mapping: skips an `eventId` it has handled and keeps each user's
 * events in order. A failure holds back that user's later events, and nobody else's.
 */
export function createEventsHandler(handle: (event: UserEvent) => void | Promise<void>) {
    // A real product keeps this in its own database, in the transaction that applies the event.
    const handled = new Set<string>();
    return async (batch: SqsEvent): Promise<SqsBatchResponse> => {
        const failedGroups = new Set<string | undefined>();
        const batchItemFailures: SqsBatchResponse['batchItemFailures'] = [];
        for (const { messageId, attributes, body } of batch.Records) {
            const group = attributes.MessageGroupId;
            if (!failedGroups.has(group)) {
                try {
                    const event = JSON.parse(body) as UserEvent;
                    if (!handled.has(event.eventId)) {
                        await handle(event);
                        handled.add(event.eventId);
                    }
                    continue;
                } catch (error) {
                    // The name only: a message can quote the event.
                    const name = error instanceof Error ? error.name : 'Error';
                    console.error(`[stub] event failed: ${name}`);
                    failedGroups.add(group);
                }
            }
            batchItemFailures.push({ itemIdentifier: messageId });
        }
        return { batchItemFailures };
    };
}
