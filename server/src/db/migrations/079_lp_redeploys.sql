-- Redespliegues v3 en dos fases (modify-range / rebalance).
--
-- Fase 1: retiro (decrease+collect) y swap. Fase 2: aprobaciones y mint, que se
-- prepara cuando la fase 1 ya se minó, con el precio de ese momento. Entre las
-- dos fases el LP no existe y los fondos están en la wallet: esta fila es lo
-- que lo recuerda (sobrevive a recargar la página o cambiar de dispositivo) y
-- lo que la fase 2 puede mintear como mucho (released_*, leído de los
-- receipts de la fase 1).
--
-- phase:
--   redeploying  fase 1 minada; falta el mint
--   done         la fase 2 minteó (new_position_identifier)
--   abandoned    la persona dejó los fondos en la wallet, o venció el plazo
--
-- Tabla nueva: no bloquea nada existente. Se puede repetir.
CREATE TABLE IF NOT EXISTS lp_redeploys (
  id                        BIGSERIAL PRIMARY KEY,
  user_id                   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action                    VARCHAR(32) NOT NULL CHECK (action IN ('modify-range', 'rebalance')),
  network                   VARCHAR(64) NOT NULL,
  version                   VARCHAR(8) NOT NULL CHECK (version = 'v3'),
  wallet_address            VARCHAR(255) NOT NULL,
  position_identifier       VARCHAR(255) NOT NULL,
  tick_lower                INTEGER NOT NULL,
  tick_upper                INTEGER NOT NULL,
  slippage_bps              INTEGER NOT NULL CHECK (slippage_bps BETWEEN 0 AND 5000),
  withdraw_tx_hashes_json   TEXT NOT NULL,
  -- Primer tx de la fase 1 (el retiro): una fase 1 solo se registra una vez.
  withdraw_tx_hash          VARCHAR(80) NOT NULL UNIQUE,
  released_amount0_raw      NUMERIC(78, 0) NOT NULL CHECK (released_amount0_raw >= 0),
  released_amount1_raw      NUMERIC(78, 0) NOT NULL CHECK (released_amount1_raw >= 0),
  phase                     VARCHAR(16) NOT NULL DEFAULT 'redeploying'
                            CHECK (phase IN ('redeploying', 'done', 'abandoned')),
  abandon_reason            VARCHAR(32),
  new_position_identifier   VARCHAR(255),
  created_at                BIGINT NOT NULL,
  updated_at                BIGINT NOT NULL,
  finished_at               BIGINT
);

-- Un solo redespliegue vivo por posición.
CREATE UNIQUE INDEX IF NOT EXISTS lp_redeploys_one_live
  ON lp_redeploys(network, lower(wallet_address), position_identifier)
  WHERE phase = 'redeploying';

CREATE INDEX IF NOT EXISTS lp_redeploys_user_live
  ON lp_redeploys(user_id, created_at DESC)
  WHERE phase = 'redeploying';
