-- Requisitos para pasar a real (fase 5): los valores que comprueba
-- services/lab/gates.service.js y el límite de sombras activas. Una sola fila; solo
-- la cambia un superuser (lab-policy.service.js) y cada cambio queda en
-- lab_policy_changes, que solo admite añadir.
--
-- Solo crea tablas nuevas: la versión anterior del servidor no las conoce. Se puede
-- repetir y no toca ninguna tabla en uso.
SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS lab_policy (
  id                          SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  backtest_min_trades         INTEGER NOT NULL DEFAULT 30 CHECK (backtest_min_trades BETWEEN 1 AND 10000),
  -- Hasta el 30 %: los barridos reservan el último 30 % (sweeps.js), así que un
  -- tramo menor sigue sin haber servido para elegir parámetros.
  backtest_reserved_pct       INTEGER NOT NULL DEFAULT 30 CHECK (backtest_reserved_pct BETWEEN 10 AND 30),
  shadow_min_days             INTEGER NOT NULL DEFAULT 14 CHECK (shadow_min_days BETWEEN 1 AND 365),
  shadow_min_closed_trades    INTEGER NOT NULL DEFAULT 10 CHECK (shadow_min_closed_trades BETWEEN 1 AND 10000),
  max_active_shadows          INTEGER NOT NULL DEFAULT 5 CHECK (max_active_shadows BETWEEN 1 AND 50),
  updated_at                  BIGINT,
  -- NULL si ese usuario se borró: quién fue queda en lab_policy_changes.
  updated_by_user_id          INTEGER REFERENCES users(id) ON DELETE SET NULL
);
INSERT INTO lab_policy (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Quién lo cambió va copiado (actor_user_id, actor_username): borrar a ese
-- superuser solo deja user_id a NULL, y es la única modificación que se admite.
CREATE TABLE IF NOT EXISTS lab_policy_changes (
  id             SERIAL PRIMARY KEY,
  user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_user_id  INTEGER NOT NULL,
  actor_username TEXT NOT NULL,
  before_json    JSONB NOT NULL,
  after_json     JSONB NOT NULL,
  created_at     BIGINT NOT NULL
);

CREATE OR REPLACE FUNCTION lab_policy_changes_append_only() RETURNS trigger AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.user_id IS NOT NULL AND NEW.user_id IS NULL
     AND (NEW.id, NEW.actor_user_id, NEW.actor_username, NEW.before_json, NEW.after_json, NEW.created_at)
         IS NOT DISTINCT FROM (OLD.id, OLD.actor_user_id, OLD.actor_username, OLD.before_json, OLD.after_json, OLD.created_at) THEN
    RETURN NEW; -- ON DELETE SET NULL del usuario
  END IF;
  RAISE EXCEPTION 'Los cambios de los requisitos solo se añaden (% no permitido)', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$fn$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER lab_policy_changes_no_change
  BEFORE UPDATE OR DELETE ON lab_policy_changes
  FOR EACH ROW EXECUTE FUNCTION lab_policy_changes_append_only();
CREATE OR REPLACE TRIGGER lab_policy_changes_no_truncate
  BEFORE TRUNCATE ON lab_policy_changes
  FOR EACH STATEMENT EXECUTE FUNCTION lab_policy_changes_append_only();
