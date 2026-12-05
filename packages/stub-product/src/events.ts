import { Consumer, stringDeserializers } from '@platformatic/kafka';
import { USER_EVENTS_TOPIC, type UserEvent } from '@portl/auth-contract';

/** One record in a batch from an event source mapping for self-managed Kafka. */
export interface KafkaRecord {
    topic: string;
    partition: number;
    offset: number;
    timestamp: number;
    timestampType: 'CREATE_TIME' | 'LOG_APPEND_TIME';
    /** Base64. */
    key?: string;
    /** Base64. */
    value: string;
    headers: Record<string, number[]>[];
}

/** What Lambda is invoked with by an event source mapping for self-managed Kafka. */
export interface SelfManagedKafkaEvent {
    eventSource: 'SelfManagedKafka';
    bootstrapServers: string;
    /** Keyed by `<topic>-<partition>`, each list in offset order. */
    records: Record<string, KafkaRecord[]>;
}

export function isKafkaEvent(event: unknown): event is SelfManagedKafkaEvent {
    return (event as { eventSource?: unknown } | null)?.eventSource === 'SelfManagedKafka';
}

/**
 * A product's handler for its event source mapping: decodes each record, skips an `eventId` it has
 * handled, and keeps each partition in order. Throwing makes AWS retry the whole batch.
 */
export function createEventsHandler(handle: (event: UserEvent) => void | Promise<void>) {
    // A real product keeps this in its own database, in the transaction that applies the event.
    const handled = new Set<string>();
    return async (batch: SelfManagedKafkaEvent): Promise<void> => {
        for (const records of Object.values(batch.records)) {
            for (const record of records) {
                const event = JSON.parse(Buffer.from(record.value, 'base64').toString()) as UserEvent;
                if (handled.has(event.eventId)) continue;
                await handle(event);
                handled.add(event.eventId);
            }
        }
    };
}

export interface EventConsumerConfig {
    brokers: string[];
    username: string;
    password: string;
    /** A product's own consumer group: its name, which is also its broker user. */
    groupId: string;
    /** Tests only. */
    topic?: string;
    /** How long to wait before reconnecting after the broker went away. */
    reconnectMs?: number;
}

/**
 * Stands in for an event source mapping where there is no AWS: reads identity's user events as the
 * product's consumer group, hands each one to `createEventsHandler(handle)` in the shape AWS would send,
 * and commits only once that has finished. Reconnects when the broker goes away. Rejects if the first
 * connection fails, such as for a wrong password.
 */
export async function consumeUserEvents(
    config: EventConsumerConfig,
    handle: (event: UserEvent) => void | Promise<void>,
) {
    const handleBatch = createEventsHandler(handle);
    let closed = false;
    let consumer: Consumer<string, string, string, string> | undefined;

    async function connect() {
        consumer = new Consumer({
            clientId: config.groupId,
            groupId: config.groupId,
            bootstrapBrokers: config.brokers,
            sasl: { mechanism: 'SCRAM-SHA-256', username: config.username, password: config.password },
            deserializers: stringDeserializers,
        });
        return consumer.consume({
            topics: [config.topic ?? USER_EVENTS_TOPIC],
            mode: 'committed',
            // A new group starts from the oldest event the topic still has.
            fallbackMode: 'earliest',
            autocommit: false,
        });
    }

    async function read(stream: Awaited<ReturnType<typeof connect>>) {
        for await (const message of stream) {
            const record: KafkaRecord = {
                topic: message.topic,
                partition: message.partition,
                offset: Number(message.offset),
                timestamp: Number(message.timestamp),
                timestampType: 'CREATE_TIME',
                key: message.key ? Buffer.from(message.key).toString('base64') : undefined,
                value: Buffer.from(message.value).toString('base64'),
                headers: [],
            };
            await handleBatch({
                eventSource: 'SelfManagedKafka',
                bootstrapServers: config.brokers.join(','),
                records: { [`${record.topic}-${record.partition}`]: [record] },
            });
            await message.commit();
        }
    }

    const first = await connect();
    const done = (async () => {
        let stream: typeof first | undefined = first;
        while (!closed) {
            try {
                stream ??= await connect();
                await read(stream);
            } catch (error) {
                if (closed) break;
                // The name only: a message can quote a record.
                console.error(`[stub] events: ${(error as Error).name}, reconnecting`);
            }
            stream = undefined;
            await consumer?.close(true).catch(() => {});
            if (!closed) await Bun.sleep(config.reconnectMs ?? 5_000);
        }
    })();

    return {
        async close(): Promise<void> {
            closed = true;
            await consumer?.close(true).catch(() => {});
            await done;
        },
    };
}
