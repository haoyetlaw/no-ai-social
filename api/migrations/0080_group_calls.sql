-- Voice and video calls in group chats. One call at a time per group; people come and go
-- until the last one leaves.
CREATE TABLE group_calls (
    id               uuid PRIMARY KEY,
    conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    started_by       uuid REFERENCES users(id) ON DELETE SET NULL,
    kind             text NOT NULL CHECK (kind IN ('audio', 'video')),
    -- Goes up with every change, so an app can tell which of two updates is newer.
    rev              bigint NOT NULL DEFAULT 1,
    created_at       timestamptz NOT NULL DEFAULT now(),
    ended_at         timestamptz
);
CREATE UNIQUE INDEX group_calls_live ON group_calls (conversation_id) WHERE ended_at IS NULL;

CREATE TABLE group_call_people (
    call_id    uuid NOT NULL REFERENCES group_calls(id) ON DELETE CASCADE,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    state      text NOT NULL CHECK (state IN ('ringing', 'joined', 'left')),
    -- The browser tab they're in the call with.
    client_id  text,
    -- Who came later. The later of two people sets up the connection between them.
    seq        bigint,
    mic        boolean NOT NULL DEFAULT true,
    cam        boolean NOT NULL DEFAULT false,
    joined_at  timestamptz,
    alive_at   timestamptz,
    PRIMARY KEY (call_id, user_id)
);
CREATE INDEX group_call_people_current ON group_call_people (user_id) WHERE state IN ('ringing', 'joined');
CREATE SEQUENCE group_call_seq;
