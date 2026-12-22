-- Límites de los bots reales (fase 5, tarea 4): tamaño y apalancamiento máximos, y
-- el valor del bot a las 00:00 UTC para medir la pérdida del día
-- (max_daily_loss_usd ya está, de 072). Los pone el paso a real (live-requests);
-- un bot con todos a NULL no tiene límites y sigue como siempre.
--
-- Solo añade columnas sin valor por defecto (sin reescribir la tabla ni tocar
-- ninguna fila): un bot que esté operando sigue igual. La versión anterior del
-- servidor no las conoce. Se puede repetir. Si un bot tiene la tabla ocupada más de
-- 10 s, falla (migration_failed) sin cambios.
SET LOCAL lock_timeout = '10s';

ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS max_size_usd NUMERIC;
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS max_leverage INTEGER;
-- Lo realizado (neto de comisiones) más lo abierto del bot a las 00:00 UTC de day_start_at.
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS day_start_equity NUMERIC;
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS day_start_at BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_max_size_check'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances ADD CONSTRAINT bot_instances_max_size_check
      CHECK (max_size_usd IS NULL OR max_size_usd > 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_max_leverage_check'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances ADD CONSTRAINT bot_instances_max_leverage_check
      CHECK (max_leverage IS NULL OR max_leverage >= 1) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_day_start_check'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances ADD CONSTRAINT bot_instances_day_start_check
      CHECK ((day_start_equity IS NULL) = (day_start_at IS NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_max_size_check;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_max_leverage_check;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_day_start_check;
