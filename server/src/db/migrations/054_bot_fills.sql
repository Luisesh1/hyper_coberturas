-- Órdenes y ejecuciones reales de los bots.
--
-- Solo añade tres tablas vacías. Las claves foráneas toman un candado breve sobre las
-- tablas referidas; lock_timeout hace fallar la migración (y reintentar al
-- reiniciar) en vez de dejar en cola a la aplicación. Sin ON DELETE CASCADE:
-- el historial de un bot archivado se conserva, y la cuenta con la que operó no
-- se puede borrar.

SET LOCAL lock_timeout = '10s';

-- Una fila por orden que envía un bot, desde antes de enviarla. Los fills solo
-- traen `oid`; `cloid` es el identificador que pone la aplicación y permite
-- averiguar el `oid` de una orden cuya respuesta se perdió (oid NULL).
CREATE TABLE IF NOT EXISTS bot_orders (
  id                     BIGSERIAL PRIMARY KEY,
  bot_instance_id        INTEGER NOT NULL REFERENCES bot_instances(id) ON DELETE RESTRICT,
  user_id                INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  -- Donde se envió: el bot puede cambiar de cuenta y de activo después.
  hyperliquid_account_id INTEGER NOT NULL REFERENCES hyperliquid_accounts(id) ON DELETE RESTRICT,
  asset                  TEXT NOT NULL,
  cloid                  TEXT,
  oid                    BIGINT,
  role                   VARCHAR(12) NOT NULL CHECK (role IN ('entry', 'exit', 'stop', 'take_profit')),
  candle_time            BIGINT,
  created_at             BIGINT NOT NULL,
  -- SL y TP: qué fue de la orden según el exchange. NULL: abierta, o sin preguntar.
  state                  VARCHAR(10) CHECK (state IN ('executed', 'cancelled', 'unknown')),
  -- SL y TP: cuándo se empezó a preguntar por ella la última vez.
  checked_at             BIGINT,
  -- El `oid` de sus fills, si al dispararse se ejecutó con otro.
  fill_oid               BIGINT,
  -- Entradas: su posición ya se acabó según los fills, y no puede tener más.
  settled                BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT bot_orders_identified_check CHECK (cloid IS NOT NULL OR oid IS NOT NULL),
  CONSTRAINT bot_orders_bot_cloid_key UNIQUE (bot_instance_id, cloid),
  CONSTRAINT bot_orders_bot_oid_key UNIQUE (bot_instance_id, oid)
);
-- De quién es un fill que llega a una cuenta.
CREATE INDEX IF NOT EXISTS bot_orders_account_oid_idx ON bot_orders (hyperliquid_account_id, oid);
CREATE INDEX IF NOT EXISTS bot_orders_account_fill_oid_idx ON bot_orders (hyperliquid_account_id, fill_oid) WHERE fill_oid IS NOT NULL;
CREATE INDEX IF NOT EXISTS bot_orders_open_entry_idx ON bot_orders (hyperliquid_account_id) WHERE role = 'entry' AND NOT settled;
CREATE INDEX IF NOT EXISTS bot_orders_unresolved_idx ON bot_orders (hyperliquid_account_id) WHERE oid IS NULL;

-- Decimales exactos, tal como los da Hyperliquid: sin pasar por coma flotante.
CREATE TABLE IF NOT EXISTS bot_fills (
  id              BIGSERIAL PRIMARY KEY,
  bot_instance_id INTEGER NOT NULL REFERENCES bot_instances(id) ON DELETE RESTRICT,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  tid             BIGINT NOT NULL,
  oid             BIGINT NOT NULL,
  time            BIGINT NOT NULL,
  asset           TEXT NOT NULL,
  side            VARCHAR(4) NOT NULL CHECK (side IN ('buy', 'sell')),
  price           NUMERIC NOT NULL,
  size            NUMERIC NOT NULL CHECK (size > 0),
  fee             NUMERIC NOT NULL,
  closed_pnl      NUMERIC NOT NULL,
  -- Posición de toda la cuenta justo antes, con signo; NULL si no se pudo leer.
  start_position  NUMERIC,
  role            VARCHAR(12) NOT NULL CHECK (role IN ('entry', 'exit', 'stop', 'take_profit', 'manual')),
  candle_time     BIGINT,
  created_at      BIGINT NOT NULL,
  CONSTRAINT bot_fills_bot_tid_key UNIQUE (bot_instance_id, tid)
);
CREATE INDEX IF NOT EXISTS bot_fills_bot_time_idx ON bot_fills (bot_instance_id, time);
CREATE INDEX IF NOT EXISTS bot_fills_bot_oid_idx ON bot_fills (bot_instance_id, oid);

-- Hasta cuándo se han repasado las ejecuciones de un bot en cada cuenta en la que
-- ha operado: si cambia de cuenta, lo pendiente de la anterior sigue pendiente.
CREATE TABLE IF NOT EXISTS bot_fill_syncs (
  bot_instance_id        INTEGER NOT NULL REFERENCES bot_instances(id) ON DELETE RESTRICT,
  hyperliquid_account_id INTEGER NOT NULL REFERENCES hyperliquid_accounts(id) ON DELETE RESTRICT,
  synced_until           BIGINT NOT NULL,
  PRIMARY KEY (bot_instance_id, hyperliquid_account_id)
);
