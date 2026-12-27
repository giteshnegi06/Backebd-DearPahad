-- Uploaded pictures. They are kept here, so the API needs no disk of its own.
CREATE TABLE uploads (
  name       text PRIMARY KEY,
  is_public  boolean NOT NULL,
  data       bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
