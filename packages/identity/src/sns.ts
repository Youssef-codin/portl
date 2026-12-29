import { PublishBatchCommand, type PublishBatchRequestEntry, SNSClient } from '@aws-sdk/client-sns';
import type { UserEvent } from '@portl/auth-contract';
import type { RelayConfig } from './config.ts';
import { describeError } from './log.ts';
import type { ClaimedEvent } from './outbox-queries.ts';

// SNS's limits for one PublishBatch. The size leaves room under 256 KiB for the ids.
const MAX_BATCH_EVENTS = 10;
const MAX_BATCH_BYTES = 250 * 1024;

export interface PublishResult {
    event: ClaimedEvent;
    /** Why SNS did not take the event. Absent if it did. */
    error?: string;
}

interface Message {
    event: ClaimedEvent;
    body: string;
}

function toMessage(claimed: ClaimedEvent): Message {
    const event: UserEvent = {
        eventId: claimed.eventId,
        type: claimed.type,
        userId: claimed.userId,
        email: claimed.email,
        username: claimed.username,
        occurredAt: claimed.occurredAt,
    };
    // SNS refuses characters that XML cannot hold. JSON already escapes the others.
    const body = JSON.stringify(event).replaceAll('\uFFFE', '\\ufffe').replaceAll('\uFFFF', '\\uffff');
    return { event: claimed, body };
}

/** A message over the size limit gets a batch of its own, so that it fails alone. */
function toBatches(messages: Message[]): Message[][] {
    const batches: Message[][] = [];
    let current: Message[] = [];
    let currentBytes = 0;

    for (const message of messages) {
        const bytes = Buffer.byteLength(message.body);
        const isFull = current.length === MAX_BATCH_EVENTS || currentBytes + bytes > MAX_BATCH_BYTES;
        if (current.length > 0 && isFull) {
            batches.push(current);
            current = [];
            currentBytes = 0;
        }
        current.push(message);
        currentBytes += bytes;
    }
    if (current.length > 0) batches.push(current);
    return batches;
}

function toEntry({ event, body }: Message): PublishBatchRequestEntry {
    return {
        Id: event.eventId,
        Message: body,
        MessageGroupId: event.userId,
        MessageDeduplicationId: event.eventId,
    };
}

export function createPublisher(config: RelayConfig, timeoutMs: number) {
    const client = new SNSClient({
        region: config.region,
        endpoint: config.endpoint,
        credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
        // Retried by the outbox instead, which survives a restart.
        maxAttempts: 1,
    });

    async function sendBatch(batch: Message[]): Promise<PublishResult[]> {
        const command = new PublishBatchCommand({
            TopicArn: config.topicArn,
            PublishBatchRequestEntries: batch.map(toEntry),
        });
        const response = await client.send(command, { abortSignal: AbortSignal.timeout(timeoutMs) });
        const accepted = response.Successful ?? [];
        const refused = response.Failed ?? [];

        return batch.map(({ event }) => {
            if (accepted.some((entry) => entry.Id === event.eventId)) return { event };
            const refusal = refused.find((entry) => entry.Id === event.eventId);
            return { event, error: refusal?.Code ?? 'NotAcknowledged' };
        });
    }

    async function publishBatch(batch: Message[]): Promise<PublishResult[]> {
        try {
            return await sendBatch(batch);
        } catch (error) {
            // The name and code only: a message can quote the events.
            const reason = describeError(error).split('\n')[0] ?? 'Error';
            return batch.map(({ event }) => ({ event, error: reason }));
        }
    }

    return {
        /** Never rejects: each event's failure is in its result. */
        async publish(events: ClaimedEvent[]): Promise<PublishResult[]> {
            const batches = toBatches(events.map(toMessage));
            const results = await Promise.all(batches.map(publishBatch));
            return results.flat();
        },
        close(): void {
            client.destroy();
        },
    };
}
