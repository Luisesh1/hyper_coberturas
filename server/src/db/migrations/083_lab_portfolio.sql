-- Prueba de cartera: la misma estrategia sobre varios activos y una cuenta compartida.
--
-- Solo añade: un tipo de experimento más, la configuración propia de cada ejecución (el
-- activo de cada tramo) y el resultado combinado. Las columnas nuevas admiten NULL: la
-- versión anterior del servidor puede correr sobre este esquema (no crea carteras). Se
-- puede repetir.
SET LOCAL lock_timeout = '10s';

ALTER TABLE experiments DROP CONSTRAINT IF EXISTS experiments_kind_check;
ALTER TABLE experiments ADD CONSTRAINT experiments_kind_check
  CHECK (kind IN ('single', 'sweep', 'walk_forward', 'portfolio'));

-- La de cada tramo de una cartera (su activo y su tamaño de referencia). NULL: la del experimento.
ALTER TABLE experiment_runs ADD COLUMN IF NOT EXISTS run_config_json JSONB;

-- El combinado: el resumen (va con la lista) y la curva de la cuenta con sus operaciones.
ALTER TABLE experiments
  ADD COLUMN IF NOT EXISTS portfolio_json        JSONB,
  ADD COLUMN IF NOT EXISTS portfolio_detail_json JSONB;
