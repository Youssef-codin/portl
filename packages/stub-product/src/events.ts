import { Consumer, stringDeserializers } from '@platformatic/kafka';
import { USER_EVENTS_TOPIC, type UserEvent } from '@portl/auth-contract';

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
 * Reads identity's user events as a product should: as its own consumer group, from where it last stopped,
 * skipping an `eventId` it has handled, and committing only once `handle` has finished. Reconnects when
 * the broker goes away. Rejects if the first connection fails, such as for a wrong password.
 */
export async function consumeUserEvents(
    config: EventConsumerConfig,
    handle: (event: UserEvent) => void | Promise<void>,
) {
    // A real product keeps this in its own database, in the transaction that applies the event.
    const handled = new Set<string>();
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
            const event = JSON.parse(message.value) as UserEvent;
            if (!handled.has(event.eventId)) {
                await handle(event);
                handled.add(event.eventId);
            }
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
