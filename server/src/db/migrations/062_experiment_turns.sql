-- Turno dentro de cada usuario: entre sus experimentos va primero el atendido hace
-- más tiempo (last_turn, del mismo contador que el reparto entre usuarios; 0: nunca),
-- así un barrido largo no deja esperando a una prueba lanzada después.
-- last_claimed_at: cuándo se tomó su última ejecución; la paciencia con lo de un
-- agente se cuenta desde ahí, no desde el alta. Con valores por defecto: la versión
-- anterior del servidor puede correr sobre este esquema. Se puede repetir.
SET LOCAL lock_timeout = '10s';

ALTER TABLE experiments
  ADD COLUMN IF NOT EXISTS last_turn       BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_claimed_at BIGINT;
