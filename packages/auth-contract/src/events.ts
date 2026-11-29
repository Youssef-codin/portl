export type UserEventType = 'user.created' | 'user.updated';

/** Delivery is at least once: consumers must accept a repeated `eventId`. */
export interface UserEvent {
    eventId: string;
    type: UserEventType;
    userId: string;
    email: string;
    username: string;
    /** ISO 8601, UTC. */
    occurredAt: string;
}
