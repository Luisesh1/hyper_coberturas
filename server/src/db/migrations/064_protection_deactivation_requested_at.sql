-- Cuando se pidio desactivar una proteccion. Se escribe ANTES de esperar al
-- candado de la evaluacion, en una escritura propia que la evaluacion no pisa
-- (reescribe strategy_state_json entero), asi que un reinicio o un fallo
-- mientras se espera no pierde la peticion: la siguiente evaluacion la cumple.
-- Se borra al reactivar. Sin valor por defecto: la version anterior del
-- servidor puede correr sobre este esquema. Se puede repetir.
SET LOCAL lock_timeout = '10s';

ALTER TABLE protected_uniswap_pools ADD COLUMN IF NOT EXISTS deactivation_requested_at BIGINT;
