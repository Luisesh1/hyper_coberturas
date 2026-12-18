-- Bots que ejecutan las intenciones de la estrategia (execution_profile = 'parity').
-- Solo añade columnas con valores por defecto constantes: la versión anterior del
-- servidor puede correr sobre este esquema y sigue operando sus bots igual. Se
-- puede repetir.
SET LOCAL lock_timeout = '10s';

-- `strategy`: el `state` de una estrategia v2 entre velas. `operator`: las órdenes
-- de la vela en curso y los SL/TP que el bot puso, para no repetir una orden tras
-- un reinicio (ver live-operator.js).
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS strategy_state_json JSONB;
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS sizing_mode VARCHAR(12) NOT NULL DEFAULT 'usd';
ALTER TABLE bot_instances ADD COLUMN IF NOT EXISTS pct_equity NUMERIC;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_sizing_mode_check'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances
      ADD CONSTRAINT bot_instances_sizing_mode_check
      CHECK (sizing_mode IN ('usd', 'pct_equity')
             AND (sizing_mode = 'usd' OR (pct_equity > 0 AND pct_equity <= 100))) NOT VALID;
  END IF;
END $$;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_sizing_mode_check;
