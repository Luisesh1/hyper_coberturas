-- Cola duradera de backtests y registro de experimentos y decisiones.
--
-- Solo añade tablas vacías: la versión anterior del servidor no las conoce y
-- puede volver a correr sobre este esquema. Las claves foráneas toman un candado
-- breve sobre las tablas referidas; lock_timeout hace fallar la migración (y
-- reintentar al reiniciar) en vez de dejar en cola a la aplicación. Se puede
-- repetir. Sin ON DELETE CASCADE.

SET LOCAL lock_timeout = '10s';

-- ── Velas ────────────────────────────────────────────────────────────────────
-- Datos de mercado, sin dueño: dos usuarios con las mismas velas comparten fila.
-- La fila no se borra: al podar se vacía candles_gz y queda la huella.
CREATE TABLE IF NOT EXISTS candle_sets (
  id           SERIAL PRIMARY KEY,
  fingerprint  TEXT NOT NULL CONSTRAINT candle_sets_fingerprint_key UNIQUE,
  asset        TEXT NOT NULL,
  timeframe    TEXT NOT NULL,
  datasource   TEXT NOT NULL,
  from_ms      BIGINT NOT NULL,
  to_ms        BIGINT NOT NULL,
  candle_count INTEGER NOT NULL,
  candles_gz   BYTEA,
  created_at   BIGINT NOT NULL,
  last_used_at BIGINT NOT NULL
);

-- ── Experimentos ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS experiments (
  id                  SERIAL PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  strategy_id         INTEGER NOT NULL,
  strategy_version_id INTEGER NOT NULL,
  hypothesis          TEXT,
  kind                VARCHAR(12) NOT NULL CHECK (kind IN ('single', 'sweep', 'walk_forward')),
  config_json         JSONB NOT NULL,
  -- Resumen del de sus ejecuciones; se actualiza en la misma transacción.
  status              VARCHAR(10) NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  created_at          BIGINT NOT NULL,
  started_at          BIGINT,
  finished_at         BIGINT,
  CONSTRAINT experiments_version_same_strategy_fkey
    FOREIGN KEY (strategy_id, strategy_version_id)
    REFERENCES strategy_versions (strategy_id, id) ON DELETE RESTRICT,
  -- Destino de la clave compuesta de las ejecuciones.
  CONSTRAINT experiments_user_id_id_key UNIQUE (user_id, id)
);
CREATE INDEX IF NOT EXISTS experiments_user_strategy_idx ON experiments (user_id, strategy_id, id);
CREATE INDEX IF NOT EXISTS experiments_version_idx ON experiments (strategy_id, strategy_version_id);
-- Cuántos tiene un usuario sin terminar.
CREATE INDEX IF NOT EXISTS experiments_active_idx ON experiments (user_id) WHERE status IN ('pending', 'running');

CREATE TABLE IF NOT EXISTS experiment_runs (
  id             SERIAL PRIMARY KEY,
  experiment_id  INTEGER NOT NULL,
  -- Copia del dueño del experimento, para repartir la cola sin cruzar tablas.
  user_id        INTEGER NOT NULL,
  ordinal        INTEGER NOT NULL,
  -- Parámetros que cambian respecto a los de la versión.
  params_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Periodo pedido; actual_*, el que cubrían los datos.
  from_ms        BIGINT NOT NULL,
  to_ms          BIGINT NOT NULL,
  actual_from_ms BIGINT,
  actual_to_ms   BIGINT,
  partial        BOOLEAN,
  status         VARCHAR(10) NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  attempts       INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_token    TEXT,
  lease_until    BIGINT,
  metrics_json   JSONB,
  -- Detalle: NULL si se podó o si no se guarda (barridos); se puede recalcular.
  operations_json JSONB,
  equity_json    JSONB,
  candle_set_id  INTEGER REFERENCES candle_sets(id) ON DELETE RESTRICT,
  engine_version TEXT,
  error_code     TEXT,
  error_message  TEXT,
  created_at     BIGINT NOT NULL,
  started_at     BIGINT,
  finished_at    BIGINT,
  CONSTRAINT experiment_runs_experiment_owner_fkey
    FOREIGN KEY (user_id, experiment_id) REFERENCES experiments (user_id, id) ON DELETE RESTRICT,
  CONSTRAINT experiment_runs_experiment_ordinal_key UNIQUE (experiment_id, ordinal),
  -- Reservada si y solo si está en marcha.
  CONSTRAINT experiment_runs_lease_check
    CHECK ((status = 'running') = (lease_token IS NOT NULL) AND (lease_token IS NULL) = (lease_until IS NULL))
);
-- Los dos de la cola son parciales: no crecen con el historial.
CREATE INDEX IF NOT EXISTS experiment_runs_pending_idx ON experiment_runs (user_id, id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS experiment_runs_lease_idx ON experiment_runs (lease_until) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS experiment_runs_candle_set_idx ON experiment_runs (candle_set_id);

-- Reparto entre usuarios: va primero el de last_turn menor. Es un contador y no
-- una hora, así que no hay empates ni depende del reloj. 0: nunca atendido.
CREATE SEQUENCE IF NOT EXISTS experiment_queue_turn_seq;
CREATE TABLE IF NOT EXISTS experiment_queue_turns (
  user_id   INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
  last_turn BIGINT NOT NULL DEFAULT 0
);

-- ── Decisiones ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS strategy_decisions (
  id                  SERIAL PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  strategy_id         INTEGER NOT NULL,
  strategy_version_id INTEGER NOT NULL,
  decision            VARCHAR(12) NOT NULL
                      CHECK (decision IN ('continuar', 'descartar', 'sombra', 'real', 'excepcion', 'detener')),
  reason              TEXT NOT NULL CHECK (btrim(reason) <> ''),
  -- En la propia fila, para que tampoco se pueda añadir evidencia después. Se
  -- comprueban al insertar; los experimentos no se borran.
  experiment_ids      INTEGER[] NOT NULL DEFAULT '{}',
  created_at          BIGINT NOT NULL,
  CONSTRAINT strategy_decisions_version_same_strategy_fkey
    FOREIGN KEY (strategy_id, strategy_version_id)
    REFERENCES strategy_versions (strategy_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS strategy_decisions_strategy_idx ON strategy_decisions (strategy_id, id);

CREATE OR REPLACE FUNCTION strategy_decisions_append_only() RETURNS trigger AS $fn$
BEGIN
  RAISE EXCEPTION 'Las decisiones solo se añaden (% no permitido)', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$fn$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER strategy_decisions_no_change
  BEFORE UPDATE OR DELETE ON strategy_decisions
  FOR EACH ROW EXECUTE FUNCTION strategy_decisions_append_only();
CREATE OR REPLACE TRIGGER strategy_decisions_no_truncate
  BEFORE TRUNCATE ON strategy_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION strategy_decisions_append_only();
