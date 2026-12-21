-- Paso a real (fase 5, tarea 3): solicitudes que aprueba una persona en la web,
-- excepciones a los requisitos y límites de los bots.
--
-- No reescribe ninguna fila de bot_instances: solo añade una columna sin valor por
-- defecto (sin reescribir la tabla) y lee los bots que ya existen para dejarlos como
-- anteriores al Laboratorio. La versión anterior del servidor no conoce estas tablas
-- ni la columna y sigue igual.
-- Se puede repetir. Todo va en la transacción de la migración: si un bot tiene la
-- tabla ocupada más de 10 s, falla (migration_failed) sin cambios.
SET LOCAL lock_timeout = '10s';

-- Pérdida diaria máxima que acepta la persona al aprobar (la aplica la tarea 4).
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS max_daily_loss_usd NUMERIC;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_max_daily_loss_check'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances ADD CONSTRAINT bot_instances_max_daily_loss_check
      CHECK (max_daily_loss_usd IS NULL OR max_daily_loss_usd > 0) NOT VALID;
  END IF;
END $$;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_max_daily_loss_check;

-- ── Excepciones ──────────────────────────────────────────────────────────────
-- Un bot real opera sin cumplir los requisitos de backtest y sombra solo con una
-- excepción para su versión, su activo y su temporalidad de ahora: al cambiar
-- cualquiera de ellos, la pierde (las pruebas y la sombra también son de esa
-- versión en ese activo y temporalidad). Un 'pre_lab' sin versión la pasa solo a la
-- primera que se le fija con el mismo activo y temporalidad (lab/live-gates.js).
--   'pre_lab'    existía antes de esta migración (se anota una vez, al crear la tabla)
--   'excepcion'  una persona lo decidió con motivo (decision_id, en strategy_decisions)
-- El requisito de cuenta no admite excepción. Solo se añaden.
DO $$
BEGIN
  IF to_regclass('bot_gate_exemptions') IS NULL THEN
    CREATE TABLE bot_gate_exemptions (
      id          SERIAL PRIMARY KEY,
      bot_id      INTEGER NOT NULL REFERENCES bot_instances(id) ON DELETE RESTRICT,
      -- La versión del bot al anotarla. NULL: aún no tenía (pin-legacy-bots).
      version_id  INTEGER REFERENCES strategy_versions(id) ON DELETE RESTRICT,
      -- El activo y la temporalidad del bot al anotarla.
      asset       TEXT NOT NULL,
      timeframe   TEXT NOT NULL,
      reason      VARCHAR(12) NOT NULL CHECK (reason IN ('pre_lab', 'excepcion')),
      decision_id INTEGER REFERENCES strategy_decisions(id) ON DELETE RESTRICT,
      created_at  BIGINT NOT NULL,
      CHECK ((reason = 'excepcion') = (decision_id IS NOT NULL))
    );
    -- Solo los que había al crear la tabla: los que vengan después cumplen los requisitos.
    INSERT INTO bot_gate_exemptions (bot_id, version_id, asset, timeframe, reason, created_at)
    SELECT id, strategy_version_id, asset, timeframe, 'pre_lab', (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint
      FROM bot_instances
     WHERE mode = 'live';
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS bot_gate_exemptions_bot_idx ON bot_gate_exemptions (bot_id, version_id);

CREATE OR REPLACE FUNCTION bot_gate_exemptions_append_only() RETURNS trigger AS $fn$
BEGIN
  RAISE EXCEPTION 'Las excepciones solo se añaden (% no permitido)', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$fn$ LANGUAGE plpgsql;
CREATE OR REPLACE TRIGGER bot_gate_exemptions_no_change
  BEFORE UPDATE OR DELETE ON bot_gate_exemptions
  FOR EACH ROW EXECUTE FUNCTION bot_gate_exemptions_append_only();
CREATE OR REPLACE TRIGGER bot_gate_exemptions_no_truncate
  BEFORE TRUNCATE ON bot_gate_exemptions
  FOR EACH STATEMENT EXECUTE FUNCTION bot_gate_exemptions_append_only();

-- ── Solicitudes ──────────────────────────────────────────────────────────────
-- Pedir el paso a real de una sombra. Vigente 7 días; la aprueba o la rechaza su
-- dueño con sesión web. Aprobada crea un solo bot (bot_id, único).
CREATE TABLE IF NOT EXISTS live_requests (
  id                  SERIAL PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  shadow_id           INTEGER NOT NULL REFERENCES bot_instances(id) ON DELETE RESTRICT,
  strategy_id         INTEGER NOT NULL,
  strategy_version_id INTEGER NOT NULL,
  asset               VARCHAR(40) NOT NULL,
  timeframe           VARCHAR(10) NOT NULL,
  -- Lo que propone quien la pide (cuenta, tamaño, apalancamiento, pérdida máxima).
  config_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  note                TEXT,
  -- La aplicación (MCP) que la pidió; NULL si fue la persona en la web.
  -- TODO(merge fase 3): FOREIGN KEY (user_id, created_by_grant_id) REFERENCES agent_grants (user_id, id).
  created_by_grant_id INTEGER,
  status              VARCHAR(10) NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  created_at          BIGINT NOT NULL,
  expires_at          BIGINT NOT NULL,
  decided_at          BIGINT,
  decided_by_user_id  INTEGER REFERENCES users(id) ON DELETE RESTRICT,
  decision_reason     TEXT,
  bot_id              INTEGER REFERENCES bot_instances(id) ON DELETE RESTRICT,
  decision_id         INTEGER REFERENCES strategy_decisions(id) ON DELETE RESTRICT,
  CONSTRAINT live_requests_version_fkey
    FOREIGN KEY (strategy_id, strategy_version_id) REFERENCES strategy_versions (strategy_id, id) ON DELETE RESTRICT,
  CONSTRAINT live_requests_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT live_requests_bot_check CHECK ((status = 'approved') = (bot_id IS NOT NULL AND decision_id IS NOT NULL)),
  CONSTRAINT live_requests_decided_check CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE INDEX IF NOT EXISTS live_requests_user_idx ON live_requests (user_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS live_requests_bot_unique ON live_requests (bot_id) WHERE bot_id IS NOT NULL;
-- Una pendiente por sombra.
CREATE UNIQUE INDEX IF NOT EXISTS live_requests_pending_unique ON live_requests (shadow_id) WHERE status = 'pending';
