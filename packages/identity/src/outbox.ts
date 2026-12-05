import type { Pool } from 'pg';

// Triggers, not Better Auth's databaseHooks: an `after` hook runs once the user change has committed,
// and a trigger also covers writes that do not go through Better Auth.
//
// Sent as one multi-statement query, so Postgres runs it in one transaction: "user" stays locked against
// writes until the backfill below has committed, so no user is missed or counted twice.
// The lock comes first because a user write locks "user" and then outbox (in its trigger), and the index
// statements lock outbox even when the index exists. The other order deadlocks.
const SCHEMA = `
lock table "user" in share row exclusive mode;

do $$ begin
    if to_regclass('outbox') is null then
        create table outbox (
            "eventId" text primary key default 'evt_' || replace(gen_random_uuid()::text, '-', ''),
            type text not null,
            -- No foreign key: an event outlives its user.
            "userId" text not null,
            email text not null,
            username text not null,
            -- Not now(), which is when the transaction began, possibly before an earlier change to the row.
            "occurredAt" timestamptz not null default clock_timestamp(),
            attempts integer not null default 0,
            "nextAttemptAt" timestamptz not null default now(),
            "sentAt" timestamptz,
            "lastError" text
        );

        -- Users from before the outbox existed. Only here: sent events are deleted after 7 days, and
        -- running this again would publish a second user.created for those users.
        insert into outbox (type, "userId", email, username, "occurredAt")
        select 'user.created', id, email, name, "createdAt" from "user";
    end if;
end $$;

create unique index if not exists outbox_one_created_per_user on outbox ("userId") where type = 'user.created';
create index if not exists outbox_unsent on outbox ("userId", "occurredAt") where "sentAt" is null;
create index if not exists outbox_sent on outbox ("sentAt") where "sentAt" is not null;

create or replace function write_user_event() returns trigger language plpgsql as $$
begin
    insert into outbox (type, "userId", email, username) values (tg_argv[0], new.id, new.email, new.name);
    return null;
end $$;

create or replace trigger user_created_event after insert on "user"
    for each row execute function write_user_event('user.created');
-- Only what an event carries: other columns changing is nothing a product can see.
create or replace trigger user_updated_event after update on "user"
    for each row when (old.email is distinct from new.email or old.name is distinct from new.name)
    execute function write_user_event('user.updated');
`;

/** Needs Better Auth's tables. Safe to run again. */
export async function migrateOutbox(pool: Pool): Promise<void> {
    await pool.query(SCHEMA);
}
