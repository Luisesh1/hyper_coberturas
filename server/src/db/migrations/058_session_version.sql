-- Versión de las sesiones web de cada persona: va en el token y sube al cambiar o
-- restablecer la contraseña y al desactivar, lo que cierra las sesiones de antes.
-- Con valor por defecto: la versión anterior del servidor puede correr sobre este
-- esquema, y sus tokens (sin versión) valen como 0. Se puede repetir.
SET LOCAL lock_timeout = '10s';

ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
