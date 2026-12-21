-- OAuth de los agentes (MCP): aplicaciones, códigos, concesiones, tokens y registro.
--
-- Solo añade tablas vacías y columnas que admiten NULL: la versión anterior del
-- servidor puede volver a correr sobre este esquema. lock_timeout hace fallar la
-- migración (y reintentar al reiniciar) en vez de dejar en cola a la aplicación.
-- Se puede repetir. Sin ON DELETE CASCADE. De códigos y tokens, solo su sha256.

SET LOCAL lock_timeout = '10s';

-- Se registran solas. Las que nunca obtuvieron una concesión se borran.
CREATE TABLE IF NOT EXISTS oauth_clients (
  id            TEXT PRIMARY KEY,
  -- Lo elige la aplicación: texto no fiable.
  name          TEXT NOT NULL,
  redirect_uris TEXT[] NOT NULL CHECK (cardinality(redirect_uris) > 0),
  created_at    BIGINT NOT NULL,
  -- La última vez que alguien empezó a conectarla: mientras decide, no se borra.
  last_authorize_at BIGINT
);

-- Permiso de una persona a una aplicación. No se borra: versiones y decisiones lo citan.
CREATE TABLE IF NOT EXISTS agent_grants (
  id             SERIAL PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  client_id      TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE RESTRICT,
  client_name    TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  scopes         TEXT[] NOT NULL CHECK (scopes <@ ARRAY['read', 'research', 'propose'] AND cardinality(scopes) > 0),
  -- La dirección de /mcp para la que vale.
  resource       TEXT NOT NULL,
  created_at     BIGINT NOT NULL,
  last_used_at   BIGINT,
  revoked_at     BIGINT,
  -- 'emergency': todas a la vez, desde el procedimiento del runbook.
  revoked_reason VARCHAR(16) CHECK (revoked_reason IN (
                   'user', 'client', 'code_reused', 'refresh_reused', 'replaced', 'password_changed', 'user_deactivated', 'emergency')),
  CONSTRAINT agent_grants_revoked_check CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  -- Destino de las claves compuestas: lo firmado por un agente es de su dueño.
  CONSTRAINT agent_grants_user_id_id_key UNIQUE (user_id, id)
);
CREATE INDEX IF NOT EXISTS agent_grants_client_idx ON agent_grants (client_id);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  -- Una pantalla de consentimiento da un solo código.
  consent_hash   TEXT NOT NULL CONSTRAINT oauth_codes_consent_key UNIQUE,
  client_id      TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE RESTRICT,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes         TEXT[] NOT NULL,
  resource       TEXT NOT NULL,
  created_at     BIGINT NOT NULL,
  expires_at     BIGINT NOT NULL,
  -- La concesión que dio. Con valor: ya está usado.
  grant_id       INTEGER REFERENCES agent_grants(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS oauth_codes_expires_idx ON oauth_codes (expires_at);
CREATE INDEX IF NOT EXISTS oauth_codes_client_idx ON oauth_codes (client_id);

CREATE TABLE IF NOT EXISTS agent_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id   INTEGER NOT NULL REFERENCES agent_grants(id) ON DELETE RESTRICT,
  kind       VARCHAR(7) NOT NULL CHECK (kind IN ('access', 'refresh')),
  scopes     TEXT[] NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  -- Renovación ya canjeada: se guarda hasta que caduca, para notar si se repite.
  used_at    BIGINT
);
CREATE INDEX IF NOT EXISTS agent_tokens_grant_idx ON agent_tokens (grant_id);
CREATE INDEX IF NOT EXISTS agent_tokens_expires_idx ON agent_tokens (expires_at);

-- Una fila por llamada de un agente que escribe. Nunca guarda código de estrategias.
CREATE TABLE IF NOT EXISTS mcp_audit_log (
  id           BIGSERIAL PRIMARY KEY,
  user_id      INTEGER NOT NULL,
  grant_id     INTEGER NOT NULL,
  tool         TEXT NOT NULL,
  ok           BOOLEAN NOT NULL,
  -- 'UNFINISHED' mientras está en marcha: si se queda así, el proceso murió a medias.
  error_code   TEXT,
  -- Solo identificadores de lo tocado.
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at   BIGINT NOT NULL,
  CONSTRAINT mcp_audit_log_grant_owner_fkey
    FOREIGN KEY (user_id, grant_id) REFERENCES agent_grants (user_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS mcp_audit_log_grant_idx ON mcp_audit_log (grant_id, id);
-- Para borrar lo de más de 90 días (agent-oauth.service.js).
CREATE INDEX IF NOT EXISTS mcp_audit_log_created_idx ON mcp_audit_log (created_at);

-- Qué experimentos lanzó un agente, y con qué clave: repetirla devuelve el mismo.
CREATE TABLE IF NOT EXISTS agent_experiments (
  experiment_id   INTEGER PRIMARY KEY,
  user_id         INTEGER NOT NULL,
  grant_id        INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL,
  -- sha256 de lo pedido: la misma clave con otra petición se rechaza.
  request_hash    TEXT NOT NULL,
  CONSTRAINT agent_experiments_grant_key UNIQUE (grant_id, idempotency_key),
  CONSTRAINT agent_experiments_grant_owner_fkey
    FOREIGN KEY (user_id, grant_id) REFERENCES agent_grants (user_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_experiments_experiment_owner_fkey
    FOREIGN KEY (user_id, experiment_id) REFERENCES experiments (user_id, id) ON DELETE RESTRICT
);

-- ── Autoría ──────────────────────────────────────────────────────────────────
-- NULL: lo hizo la persona en la web.
ALTER TABLE strategy_versions  ADD COLUMN IF NOT EXISTS created_by_grant_id INTEGER;
ALTER TABLE strategy_decisions ADD COLUMN IF NOT EXISTS created_by_grant_id INTEGER;
-- La estrategia la creó un agente (create_strategy): su borrador es de la aplicación.
ALTER TABLE strategies         ADD COLUMN IF NOT EXISTS created_by_grant_id INTEGER;
-- La prueba la canceló un agente (cancel_experiment), aunque la lanzara la persona.
ALTER TABLE experiments        ADD COLUMN IF NOT EXISTS cancelled_by_grant_id INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'strategy_versions_grant_owner_fkey'
                  AND conrelid = 'strategy_versions'::regclass) THEN
    ALTER TABLE strategy_versions ADD CONSTRAINT strategy_versions_grant_owner_fkey
      FOREIGN KEY (created_by_user_id, created_by_grant_id)
      REFERENCES agent_grants (user_id, id) ON DELETE RESTRICT NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'strategy_decisions_grant_owner_fkey'
                  AND conrelid = 'strategy_decisions'::regclass) THEN
    ALTER TABLE strategy_decisions ADD CONSTRAINT strategy_decisions_grant_owner_fkey
      FOREIGN KEY (user_id, created_by_grant_id)
      REFERENCES agent_grants (user_id, id) ON DELETE RESTRICT NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'strategies_grant_owner_fkey'
                  AND conrelid = 'strategies'::regclass) THEN
    ALTER TABLE strategies ADD CONSTRAINT strategies_grant_owner_fkey
      FOREIGN KEY (user_id, created_by_grant_id)
      REFERENCES agent_grants (user_id, id) ON DELETE RESTRICT NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'experiments_cancel_grant_owner_fkey'
                  AND conrelid = 'experiments'::regclass) THEN
    ALTER TABLE experiments ADD CONSTRAINT experiments_cancel_grant_owner_fkey
      FOREIGN KEY (user_id, cancelled_by_grant_id)
      REFERENCES agent_grants (user_id, id) ON DELETE RESTRICT NOT VALID;
  END IF;
END $$;
ALTER TABLE strategy_versions  VALIDATE CONSTRAINT strategy_versions_grant_owner_fkey;
ALTER TABLE strategy_decisions VALIDATE CONSTRAINT strategy_decisions_grant_owner_fkey;
ALTER TABLE strategies         VALIDATE CONSTRAINT strategies_grant_owner_fkey;
ALTER TABLE experiments        VALIDATE CONSTRAINT experiments_cancel_grant_owner_fkey;
