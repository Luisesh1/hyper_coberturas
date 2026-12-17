-- Reintentos de una ejecución que no gastan intento: cuántos lleva y desde cuándo
-- se puede volver a reclamar. Con valor por defecto: la versión anterior del
-- servidor puede correr sobre este esquema. Se puede repetir.
SET LOCAL lock_timeout = '10s';

ALTER TABLE experiment_runs
  ADD COLUMN IF NOT EXISTS requeues    INTEGER NOT NULL DEFAULT 0 CHECK (requeues >= 0),
  ADD COLUMN IF NOT EXISTS retry_after BIGINT NOT NULL DEFAULT 0;
