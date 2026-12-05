export type UserEventType = 'user.created' | 'user.updated';

/** Where identity publishes user events, keyed by `userId`, with a `UserEvent` as JSON for the value. */
export const USER_EVENTS_TOPIC = 'identity.user-events';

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
