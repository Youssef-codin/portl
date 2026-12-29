export type UserEventType = 'user.created' | 'user.updated';

/**
 * The SNS FIFO topic identity publishes user events to. Each message is a `UserEvent` as JSON, with the
 * `userId` as its message group and the `eventId` as its deduplication id.
 */
export const USER_EVENTS_TOPIC = 'identity-user-events.fifo';

/**
 * Delivery is at least once: consumers must accept a repeated `eventId`.
 * One user's events arrive in the order they happened.
 */
export interface UserEvent {
    eventId: string;
    type: UserEventType;
    userId: string;
    email: string;
    username: string;
    /** ISO 8601, UTC, to the microsecond. */
    occurredAt: string;
}
