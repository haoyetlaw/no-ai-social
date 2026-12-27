-- The language someone without an account wrote to support in, for the emails about their ticket.
ALTER TABLE support_tickets ADD COLUMN guest_language text NOT NULL DEFAULT '';
