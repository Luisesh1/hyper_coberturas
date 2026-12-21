-- Bots en sombra (fase 5): `mode = 'shadow'` corre una versión con velas reales y
-- capital simulado, sin cuenta. Los bots de siempre quedan en 'live' y siguen igual.
--
-- La versión anterior del servidor puede correr sobre este esquema: no escribe
-- `mode` (le toca 'live') y siempre da cuenta; sus consultas unen bot_instances con
-- hyperliquid_accounts con JOIN, así que una sombra, que nunca tiene cuenta, no le
-- aparece ni la puede activar. En el informe de uso de wallets saldría como
-- referencia sin cuenta («unresolved»), que no reserva ni bloquea nada.
-- Se puede repetir. Todo va en la transacción de la migración: si un bot tiene la
-- tabla ocupada más de 10 s, falla (migration_failed) sin cambios.
SET LOCAL lock_timeout = '10s';

ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS mode VARCHAR(10) NOT NULL DEFAULT 'live';
-- De la sombra: simulador, `state` de la estrategia y huecos (shadow-runtime.js), con
-- tope de tamaño: se escribe con cada vela. NULL en los 'live'.
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS shadow_state_json JSONB;
-- Sus operaciones cerradas, aparte: solo se escribe cuando cierra una, y la vela de
-- siempre no reescribe todo el historial.
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS shadow_trades_json JSONB;
-- Capital simulado con el que empezó la sombra.
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS shadow_equity_usd NUMERIC;
-- El bot 'live' que salió de esta sombra (tarea 3).
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS source_shadow_id INTEGER;
-- Por qué un bot 'live' opera sin cumplir los requisitos (tareas 2 y 3).
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS gate_exempt_reason TEXT;
-- La aplicación (MCP) que lo inició; NULL si fue la persona en la web.
-- TODO(merge fase 3): FOREIGN KEY (user_id, created_by_grant_id) REFERENCES
-- agent_grants (user_id, id) ON DELETE RESTRICT, como strategies_grant_owner_fkey.
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS created_by_grant_id INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_mode_check'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances ADD CONSTRAINT bot_instances_mode_check
      CHECK (mode IN ('live', 'shadow')) NOT VALID;
  END IF;
  -- La cuenta solo falta en una sombra.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_account_required_check'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances ADD CONSTRAINT bot_instances_account_required_check
      CHECK (mode = 'shadow' OR hyperliquid_account_id IS NOT NULL) NOT VALID;
  END IF;
  -- Y una sombra nunca tiene cuenta, capital ni ejecución que no sea la de las
  -- intenciones: así ninguna consulta de los bots reales puede llegar a operarla.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_shadow_shape_check'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances ADD CONSTRAINT bot_instances_shadow_shape_check
      CHECK (mode = 'live' OR (hyperliquid_account_id IS NULL AND shadow_equity_usd > 0
                               AND execution_profile = 'parity' AND managed_position_json IS NULL)) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_source_shadow_fkey'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances ADD CONSTRAINT bot_instances_source_shadow_fkey
      FOREIGN KEY (source_shadow_id) REFERENCES bot_instances(id) ON DELETE RESTRICT NOT VALID;
  END IF;
END $$;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_mode_check;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_account_required_check;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_shadow_shape_check;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_source_shadow_fkey;

-- Después del CHECK: en ningún momento puede quedar un bot 'live' sin cuenta.
ALTER TABLE bot_instances ALTER COLUMN hyperliquid_account_id DROP NOT NULL;

-- El repaso de las sombras y el límite por persona.
CREATE INDEX IF NOT EXISTS bot_instances_active_shadows_idx
  ON bot_instances(user_id)
  WHERE mode = 'shadow' AND status = 'active' AND archived_at IS NULL;
