-- Versiones inmutables de estrategia y archivado en lugar de borrado.
--
-- Se aplica al arrancar el servidor sobre una base con datos reales, así que:
--   * no borra ni reescribe filas;
--   * los candados son breves: las tablas viejas solo ganan columnas sin
--     reescritura y las claves foráneas se recrean con NOT VALID + VALIDATE;
--   * lock_timeout hace fallar la migración (y reintentar al reiniciar) en vez
--     de dejar en cola las consultas de la aplicación detrás de un candado;
--   * se puede repetir sin cambiar nada.
-- Ninguna tabla nueva usa ON DELETE CASCADE.

SET LOCAL lock_timeout = '10s';

-- ── Versiones ────────────────────────────────────────────────────────────────
-- created_by_grant_id llega en la fase 3, no aquí.
CREATE TABLE IF NOT EXISTS strategy_versions (
  id                 SERIAL PRIMARY KEY,
  strategy_id        INTEGER NOT NULL REFERENCES strategies(id) ON DELETE RESTRICT,
  number             INTEGER NOT NULL CHECK (number > 0),
  parent_version_id  INTEGER,
  script_source      TEXT NOT NULL,
  params_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
  indicators_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Slugs que usa el código según el análisis al guardar; NULL si no está claro
  -- (se fijaron todos). Permite saber si hay cambios sin volver a analizarlo.
  used_indicators_json JSONB,
  contract           VARCHAR(10) NOT NULL DEFAULT 'legacy' CHECK (contract IN ('legacy', 'v2')),
  content_hash       TEXT NOT NULL,
  change_note        TEXT,
  created_by_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at         BIGINT NOT NULL,
  CONSTRAINT strategy_versions_strategy_number_key UNIQUE (strategy_id, number),
  -- Destino de la clave compuesta del padre.
  CONSTRAINT strategy_versions_strategy_id_id_key UNIQUE (strategy_id, id),
  -- El padre ha de ser una versión de la MISMA estrategia (con padre NULL no se comprueba).
  CONSTRAINT strategy_versions_parent_same_strategy_fkey
    FOREIGN KEY (strategy_id, parent_version_id)
    REFERENCES strategy_versions (strategy_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS strategy_versions_strategy_hash_idx
  ON strategy_versions(strategy_id, content_hash);

-- Rechaza UPDATE y DELETE, también el que llegue en cascada desde users o
-- strategies, y TRUNCATE. Para borrar una versión hay que quitar el disparador
-- a propósito; nada de la aplicación lo hace.
CREATE OR REPLACE FUNCTION strategy_versions_immutable() RETURNS trigger AS $fn$
BEGIN
  RAISE EXCEPTION 'Las versiones de estrategia son inmutables (% no permitido)', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$fn$ LANGUAGE plpgsql;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'strategy_versions_no_change'
                  AND tgrelid = 'strategy_versions'::regclass) THEN
    CREATE TRIGGER strategy_versions_no_change
      BEFORE UPDATE OR DELETE ON strategy_versions
      FOR EACH ROW EXECUTE FUNCTION strategy_versions_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'strategy_versions_no_truncate'
                  AND tgrelid = 'strategy_versions'::regclass) THEN
    CREATE TRIGGER strategy_versions_no_truncate
      BEFORE TRUNCATE ON strategy_versions
      FOR EACH STATEMENT EXECUTE FUNCTION strategy_versions_immutable();
  END IF;
END $$;

-- ── Archivado y versión fijada ───────────────────────────────────────────────
-- Sin DEFAULT volátil ni reescritura: PostgreSQL 11+ guarda el valor por
-- defecto constante en el catálogo.
ALTER TABLE strategies    ADD COLUMN IF NOT EXISTS archived_at BIGINT;
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS archived_at BIGINT;
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS strategy_version_id INTEGER;
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS managed_position_json JSONB;
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS execution_profile VARCHAR(10) NOT NULL DEFAULT 'legacy';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_execution_profile_check'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances
      ADD CONSTRAINT bot_instances_execution_profile_check
      CHECK (execution_profile IN ('legacy', 'parity')) NOT VALID;
  END IF;
END $$;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_execution_profile_check;

DO $$
BEGIN
  -- La versión de un bot ha de ser de SU estrategia (sin versión no se comprueba).
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_version_same_strategy_fkey'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances
      ADD CONSTRAINT bot_instances_version_same_strategy_fkey
      FOREIGN KEY (strategy_id, strategy_version_id)
      REFERENCES strategy_versions (strategy_id, id) ON DELETE RESTRICT NOT VALID;
  END IF;
  -- Un bot archivado nunca opera.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_archived_not_active_check'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances
      ADD CONSTRAINT bot_instances_archived_not_active_check
      CHECK (archived_at IS NULL OR status <> 'active') NOT VALID;
  END IF;
END $$;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_version_same_strategy_fkey;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_archived_not_active_check;

-- ── CASCADE a RESTRICT ───────────────────────────────────────────────────────
-- Se busca la restricción real por tabla, columna y tabla referenciada (no por
-- su nombre) y se recrea con el mismo nombre. NOT VALID evita el escaneo bajo
-- candado; VALIDATE solo toma SHARE UPDATE EXCLUSIVE. Si ya es RESTRICT, no
-- hace nada.
DO $$
DECLARE
  spec  RECORD;
  found RECORD;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('bot_instances',          'strategy_id',            'strategies'),
      ('bot_instances',          'hyperliquid_account_id', 'hyperliquid_accounts'),
      ('protected_uniswap_pools','hyperliquid_account_id', 'hyperliquid_accounts'),
      ('bot_runs',               'bot_instance_id',        'bot_instances')
    ) AS s(tbl, col, ref_tbl)
  LOOP
    FOR found IN
      SELECT c.conname
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
       WHERE c.contype = 'f'
         AND c.conrelid = spec.tbl::regclass
         AND c.confrelid = spec.ref_tbl::regclass
         AND array_length(c.conkey, 1) = 1
         AND a.attname = spec.col
         AND c.confdeltype <> 'r'
    LOOP
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', spec.tbl, found.conname);
      EXECUTE format(
        'ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s(id) ON DELETE RESTRICT NOT VALID',
        spec.tbl, found.conname, spec.col, spec.ref_tbl);
      EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', spec.tbl, found.conname);
    END LOOP;
  END LOOP;
END $$;
