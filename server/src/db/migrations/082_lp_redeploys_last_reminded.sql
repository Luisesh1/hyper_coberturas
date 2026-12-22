-- Redespliegues v3: recordatorio cuando nadie retoma la fase 2.
--
-- Decisión de la persona: pasadas 24 h sin actividad el redespliegue NO se
-- abandona (el hedge sigue abierto); se le recuerda por Telegram, como mucho
-- una vez cada 24 h. last_reminded_at (ms) se reserva en la base antes de
-- enviar el aviso, así que un reinicio del servidor no lo repite.
--
-- Solo toca lp_redeploys (079). Se puede repetir.
ALTER TABLE lp_redeploys ADD COLUMN IF NOT EXISTS last_reminded_at BIGINT;
