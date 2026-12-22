-- Las sombras que inicia un agente (start_shadow, MCP): como agent_experiments (057),
-- la clave que manda con cada una, para que repetir la misma petición devuelva la
-- misma sombra en vez de abrir otra. Tabla nueva: no toca bot_instances ni a ningún
-- bot que esté operando. Sin ON DELETE CASCADE. Se puede repetir.
CREATE TABLE IF NOT EXISTS agent_shadows (
  bot_id          INTEGER PRIMARY KEY REFERENCES bot_instances (id) ON DELETE RESTRICT,
  user_id         INTEGER NOT NULL,
  grant_id        INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL,
  -- sha256 de lo pedido: la misma clave con otra petición se rechaza.
  request_hash    TEXT NOT NULL,
  CONSTRAINT agent_shadows_grant_key UNIQUE (grant_id, idempotency_key),
  CONSTRAINT agent_shadows_grant_owner_fkey
    FOREIGN KEY (user_id, grant_id) REFERENCES agent_grants (user_id, id) ON DELETE RESTRICT
);
