-- Pedir más (fase 5): subir los máximos aprobados de un bot real es otra solicitud,
-- que la persona aprueba con su contraseña como un paso a real.
--   kind 'live'   la de siempre: una sombra pasa a real; al aprobarla, bot_id es el
--                 bot que se crea.
--   kind 'raise'  subir los máximos del bot bot_id (desde que se pide); config_json
--                 lleva los máximos nuevos (sizeUsd, leverage, maxDailyLossUsd).
-- Solo toca live_requests (columna con valor por defecto constante: sin reescribir la
-- tabla; restricciones e índices nuevos). No bloquea bot_instances ni para ningún
-- bot. Se puede repetir.
SET LOCAL lock_timeout = '10s';

ALTER TABLE live_requests ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'live';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'live_requests_kind_check' AND conrelid = 'live_requests'::regclass) THEN
    ALTER TABLE live_requests ADD CONSTRAINT live_requests_kind_check CHECK (kind IN ('live', 'raise'));
  END IF;
  -- Una de subir lleva su bot desde que se pide; aprobada, además su decisión.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'live_requests_bot_kind_check' AND conrelid = 'live_requests'::regclass) THEN
    ALTER TABLE live_requests ADD CONSTRAINT live_requests_bot_kind_check CHECK (
      (kind = 'live' AND (status = 'approved') = (bot_id IS NOT NULL AND decision_id IS NOT NULL))
      OR (kind = 'raise' AND bot_id IS NOT NULL AND (status = 'approved') = (decision_id IS NOT NULL))
    );
  END IF;
END $$;
ALTER TABLE live_requests DROP CONSTRAINT IF EXISTS live_requests_bot_check;

-- Un bot sale de una sola solicitud de paso a real; de subir, una pendiente por bot.
CREATE UNIQUE INDEX IF NOT EXISTS live_requests_live_bot_unique ON live_requests (bot_id) WHERE bot_id IS NOT NULL AND kind = 'live';
CREATE UNIQUE INDEX IF NOT EXISTS live_requests_raise_pending_unique ON live_requests (bot_id) WHERE status = 'pending' AND kind = 'raise';
DROP INDEX IF EXISTS live_requests_bot_unique;
-- Una pendiente de paso a real por sombra (las de subir no cuentan).
CREATE UNIQUE INDEX IF NOT EXISTS live_requests_live_pending_unique ON live_requests (shadow_id) WHERE status = 'pending' AND kind = 'live';
DROP INDEX IF EXISTS live_requests_pending_unique;
