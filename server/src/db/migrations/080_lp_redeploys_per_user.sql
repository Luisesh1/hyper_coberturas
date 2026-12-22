-- Redespliegues v3: aislados por usuario y con el hash del mint de la fase 2.
--
-- 1) El hash del retiro y la fila viva eran únicos para todos: otra cuenta
--    podía registrar el hash público del retiro de alguien y bloquearle la
--    fase 2. Ahora son únicos por usuario; lo ajeno no toca a nadie.
-- 2) mint_tx_hash: el mint de la fase 2 se registra en cuanto la wallet lo
--    envía, para que preparar otro mint o abandonar compruebe antes la cadena.
-- 3) withdraw_block: bloque del retiro (referencia para buscar el mint).
-- 4) mint_token_floor: el mayor tokenId de la wallet al registrar la fase 1.
--    Los tokenId del PositionManager solo crecen: el mint de la fase 2 (que
--    solo puede prepararse después del registro) queda por encima, y un LP
--    que la wallet ya tenía, aunque sea del mismo pool y rango, por debajo.
--    Texto: es un uint256. NULL (filas de antes): solo cuenta el hash del mint.
--
-- Solo toca lp_redeploys (079). Se puede repetir.
ALTER TABLE lp_redeploys ADD COLUMN IF NOT EXISTS mint_tx_hash VARCHAR(80);
ALTER TABLE lp_redeploys ADD COLUMN IF NOT EXISTS withdraw_block BIGINT;
ALTER TABLE lp_redeploys ADD COLUMN IF NOT EXISTS mint_token_floor VARCHAR(80);

ALTER TABLE lp_redeploys DROP CONSTRAINT IF EXISTS lp_redeploys_withdraw_tx_hash_key;
CREATE UNIQUE INDEX IF NOT EXISTS lp_redeploys_user_withdraw
  ON lp_redeploys(user_id, withdraw_tx_hash);

DROP INDEX IF EXISTS lp_redeploys_one_live;
CREATE UNIQUE INDEX IF NOT EXISTS lp_redeploys_one_live_per_user
  ON lp_redeploys(user_id, network, lower(wallet_address), position_identifier)
  WHERE phase = 'redeploying';
