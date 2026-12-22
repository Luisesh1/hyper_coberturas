-- Historial de funding de Hyperliquid, para no volver a pedirlo: cada simulación
-- larga gastaría varios minutos del cupo que comparte con las coberturas. Son datos
-- de mercado, sin dueño. Solo añade una tabla vacía: la versión anterior del servidor
-- puede correr sobre este esquema. Se puede repetir.
SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS funding_rates (
  asset      TEXT NOT NULL,
  -- Bloques de 500 horas: lo que cabe en una respuesta de la API.
  from_ms    BIGINT NOT NULL,
  -- Una tasa por hora desde from_ms, o null donde la API no la dio.
  rates      JSONB NOT NULL CHECK (jsonb_typeof(rates) = 'array'),
  fetched_at BIGINT NOT NULL,
  PRIMARY KEY (asset, from_ms)
);
