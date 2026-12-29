import type { SqsBatchResponse, SqsEvent, SqsRecord } from './events.ts';
import { verifySigV4 } from './sigv4.ts';

export interface LocalEventsConfig {
    topicArn: string;
    accessKeyId: string;
    secretAccessKey: string;
    /** How long a failed message stays hidden, as a queue's visibility timeout. */
    retryMs?: number;
}

type EventsHandler = (event: SqsEvent) => Promise<SqsBatchResponse>;

const xml = (status: number, body: string) =>
    new Response(body, { status, headers: { 'content-type': 'text/xml' } });

const refuse = (status: number, code: string) =>
    xml(
        status,
        `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code></Error><RequestId>local</RequestId></ErrorResponse>`,
    );

/**
 * Stands in for the SNS FIFO topic, a FIFO queue for each subscriber and its event source mapping, where
 * there is no AWS. Takes only signed `PublishBatch` calls. Holds everything in memory.
 */
export function createLocalEvents(config: LocalEventsConfig) {
    const region = config.topicArn.split(':')[3] ?? '';
    const credentials = {
        region,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
    };
    const seen = new Set<string>();
    const subscribers: ((record: SqsRecord, group: string) => void)[] = [];
    let closed = false;

    function subscribe(handler: EventsHandler): void {
        const groups = new Map<string, Promise<void>>();

        async function deliver(record: SqsRecord): Promise<void> {
            while (!closed) {
                try {
                    const { batchItemFailures } = await handler({ Records: [record] });
                    if (batchItemFailures.length === 0) return;
                } catch {
                    // A handler that throws fails its whole batch, which is this one message.
                }
                await Bun.sleep(config.retryMs ?? 5_000);
            }
        }

        subscribers.push((record, group) => {
            const next = (groups.get(group) ?? Promise.resolve()).then(() => deliver(record));
            groups.set(group, next);
            next.then(() => {
                if (groups.get(group) === next) groups.delete(group);
            });
        });
    }

    function accept(body: string, group: string, deduplicationId: string): string {
        const messageId = crypto.randomUUID();
        // SNS acknowledges a repeat without delivering it.
        if (seen.has(deduplicationId)) return messageId;
        seen.add(deduplicationId);
        const record: SqsRecord = {
            messageId,
            receiptHandle: messageId,
            body,
            attributes: { MessageGroupId: group, MessageDeduplicationId: deduplicationId },
            messageAttributes: {},
            md5OfBody: new Bun.CryptoHasher('md5').update(body).digest('hex'),
            eventSource: 'aws:sqs',
            eventSourceARN: config.topicArn.replace(':sns:', ':sqs:'),
            awsRegion: region,
        };
        for (const enqueue of subscribers) enqueue(record, group);
        return messageId;
    }

    return {
        subscribe,
        async fetch(request: Request): Promise<Response> {
            const body = await request.arrayBuffer();
            if (!(await verifySigV4(request, body, credentials, 'sns'))) {
                return refuse(403, 'SignatureDoesNotMatch');
            }
            const form = new URLSearchParams(new TextDecoder().decode(body));
            if (form.get('Action') !== 'PublishBatch') return refuse(400, 'InvalidAction');
            if (form.get('TopicArn') !== config.topicArn) return refuse(404, 'NotFound');

            let results = '';
            for (let n = 1; ; n++) {
                const field = (name: string) =>
                    form.get(`PublishBatchRequestEntries.member.${n}.${name}`) ?? '';
                const id = field('Id');
                if (!id) break;
                const messageId = accept(
                    field('Message'),
                    field('MessageGroupId'),
                    field('MessageDeduplicationId'),
                );
                results += `<member><Id>${id}</Id><MessageId>${messageId}</MessageId></member>`;
            }
            return xml(
                200,
                `<PublishBatchResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/"><PublishBatchResult><Successful>${results}</Successful><Failed/></PublishBatchResult><ResponseMetadata><RequestId>local</RequestId></ResponseMetadata></PublishBatchResponse>`,
            );
        },
        close(): void {
            closed = true;
        },
    };
}
