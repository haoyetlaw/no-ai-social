-- Finding people and series. Indexes only: no data is changed or removed.

-- Names without accents and capitals, so "jose" also finds José.
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;
CREATE FUNCTION fold(name text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS
$$ SELECT lower(public.unaccent('public.unaccent'::regdictionary, name)) $$;

CREATE INDEX users_display_name_fold ON users USING gin (fold(display_name) gin_trgm_ops);

CREATE INDEX series_title_trgm ON series USING gin (title gin_trgm_ops);
CREATE INDEX series_description_trgm ON series USING gin (description gin_trgm_ops);
