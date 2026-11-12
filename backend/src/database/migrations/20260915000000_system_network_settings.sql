CREATE TABLE IF NOT EXISTS system_network_settings (
  id varchar(32) PRIMARY KEY CHECK (id = 'singleton'),
  hosts jsonb NOT NULL DEFAULT '[]'::jsonb,
  dns_servers jsonb NOT NULL DEFAULT '[]'::jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by varchar(128),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO system_network_settings (id) VALUES ('singleton') ON CONFLICT (id) DO NOTHING;
