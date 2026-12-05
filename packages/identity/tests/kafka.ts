import { Admin, Producer, stringSerializers } from '@platformatic/kafka';

// Deliberately not KAFKA_*: Bun loads .env, which may point at a real broker.
// The passwords are the local ones from compose.override.yaml.
export const BROKERS = (process.env.TEST_KAFKA_BROKERS ?? 'localhost:19092').split(',');
const PASSWORDS: Record<string, string> = {
    admin: process.env.TEST_KAFKA_ADMIN_PASSWORD ?? 'local-admin',
    identity: process.env.TEST_KAFKA_IDENTITY_PASSWORD ?? 'local-identity',
    stub: process.env.TEST_KAFKA_STUB_PASSWORD ?? 'local-stub',
};

export function login(username: 'admin' | 'identity' | 'stub') {
    return { brokers: BROKERS, username, password: PASSWORDS[username] as string };
}

const sasl = (username: 'admin' | 'identity' | 'stub') => ({
    mechanism: 'SCRAM-SHA-256' as const,
    username,
    password: PASSWORDS[username] as string,
});

/** A topic of the test's own, deleted by the returned function. */
export async function createTopic(): Promise<{ topic: string; drop: () => Promise<void> }> {
    const topic = `portl.test.${crypto.randomUUID()}`;
    const admin = new Admin({ clientId: 'portl-test', bootstrapBrokers: BROKERS, sasl: sasl('admin') });
    await admin.createTopics({ topics: [topic], partitions: 3, replicas: 1 });
    return {
        topic,
        async drop() {
            await admin.deleteTopics({ topics: [topic] });
            await admin.close();
        },
    };
}

/** Resolves with the error, or undefined if the broker accepted the record. */
export async function tryPublish(
    username: 'identity' | 'stub',
    topic: string,
    idempotent: boolean,
): Promise<Error | undefined> {
    const producer = new Producer({
        clientId: 'portl-test',
        bootstrapBrokers: BROKERS,
        sasl: sasl(username),
        serializers: stringSerializers,
        idempotent,
        acks: -1,
        retries: 0,
    });
    try {
        await producer.send({ messages: [{ topic, key: 'usr_forged', value: '{}' }] });
        return undefined;
    } catch (error) {
        return error as Error;
    } finally {
        await producer.close();
    }
}
