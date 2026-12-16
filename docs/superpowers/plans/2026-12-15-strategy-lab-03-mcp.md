# Fase 3: MCP — plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Que un agente pueda leer, versionar y probar estrategias en nombre de una persona, sin acceso a dinero ni claves.

**Architecture:** `/mcp` monta herramientas sobre los servicios de `lab/`, con OAuth 2.1 propio (decisión del usuario, 2026-12-16: compatible con ChatGPT) y tokens ajenos a la sesión web.

**Tech Stack, Global Constraints y contratos:** ver `2026-12-15-strategy-lab-00-integral.md`. Añade `@modelcontextprotocol/sdk`, en la versión estable que admita Zod 4.

**Spec:** `docs/superpowers/specs/2026-12-15-strategy-lab-design.md` (§7, §8)

## Review Focus

1. **Token de agente usado en `/api`:** 401 → Task 1.
2. **Usuario desactivado con token vigente:** deja de funcionar al momento → Task 1.
3. **Agente que guarda una versión mientras la persona edita:** no pisa su borrador → Task 2.
4. **Código o nombres con instrucciones para el agente:** se devuelven como datos en campos JSON, no mezclados con la guía → Task 2.
5. **El agente repite `run_experiment` tras un corte:** con la misma `idempotencyKey` devuelve el mismo experimento → Task 2.

### Task 1: OAuth para agentes

**Files:** Create la migración `agent_oauth` (`oauth_clients`, `oauth_codes`, `agent_grants`, `agent_tokens`, `mcp_audit_log`, `strategy_versions.created_by_grant_id`, `strategy_decisions.created_by_grant_id`), `server/src/repositories/agent-oauth.repository.js`, `server/src/services/agent-oauth.service.js`, `server/src/routes/agent-oauth.routes.js`, `server/src/middleware/mcp-auth.middleware.js`, `server/test/agent-oauth.test.js`, `client/src/pages/AgentConsentPage.jsx` y test.

**Interfaces:** Produces `verifyAccessToken(raw) -> { userId, grantId, clientName, scopes } | null`, `listGrants(userId)`, `revokeGrant(userId, grantId)`. Donde otros planes dicen `tokenId` o `created_by_token_id`, es `grantId` y `created_by_grant_id`.

**Decisiones** (requisitos leídos en developers.openai.com/apps-sdk/build/auth el 2026-12-16; releer antes de implementar):
- Un solo método para todos los agentes: ChatGPT, Claude y Claude Code. Sin claves personales.
- Descubrimiento: `/.well-known/oauth-protected-resource` y `/.well-known/oauth-protected-resource/mcp`; `/.well-known/oauth-authorization-server`. 401 en `/mcp` con `WWW-Authenticate: Bearer resource_metadata="...", scope="read"`.
- Código de autorización con PKCE `S256` obligatorio; `resource` obligatorio e igual a la URL pública de `/mcp`; `iss` en toda respuesta, también en las de error, y `authorization_response_iss_parameter_supported: true`.
- Registro dinámico (`/oauth/register`), limitado por IP y con caducidad de clientes sin usar. Método `none`. No se anuncia CIMD: evita que el servidor descargue URL ajenas.
- Solo se aceptan redirecciones exactas de una lista: `https://chatgpt.com/connector_platform_oauth_redirect`, `https://chatgpt.com/connector/oauth/{id}`, `https://claude.ai/api/mcp/auth_callback` y loopback `http://127.0.0.1|localhost:{puerto}`. La lista es configurable.
- `/oauth/authorize` valida y lleva a la pantalla de consentimiento, que exige sesión web: muestra la aplicación, a dónde devuelve, los permisos y la persona. El nombre del cliente es texto no fiable. Aprobar es un POST con protección CSRF; la página no se puede incrustar.
- Códigos de un uso, 60 s. Tokens opacos, solo su sha256: acceso 1 h, renovación 30 días con rotación; reutilizar una renovación revoca la concesión.
- Permisos `read`, `research`, `propose` (este no se ofrece hasta la fase 5).

- [ ] Tests que fallan: flujo completo con el cliente OAuth del SDK; sin PKCE o con `plain` → error; redirección fuera de la lista → nunca se redirige; código usado dos veces revoca lo emitido; `resource` distinto → error; renovación reutilizada revoca; concesión revocada o usuario inactivo → 401 al momento; JWT en `/mcp` → 401; token de agente en `/api` → 401; ningún secreto en logs; `iss` exacto en éxito y error.
- [ ] Implementar, pasar, commit `feat(auth): oauth for strategy agents`.

### Task 2: Servidor MCP

**Files:** Create `server/src/mcp/{index,tools,guide}.js`, `server/test/mcp.test.js`. Modify `server/src/app.js`, `nginx/nginx.dev.conf`, `nginx/nginx.prod.conf`.

**Interfaces:** herramientas `get_strategy_guide`, `list_strategies`, `get_strategy`, `get_version`, `diff_versions`, `get_experiment`, `compare_runs`, `get_bot_status` (`read`); `create_strategy`, `save_version`, `validate_strategy`, `run_experiment`, `cancel_experiment`, `record_decision` (`research`). `run_experiment` devuelve `{ experimentId, status, labUrl, chartUrl }`.

**Decisiones:** Streamable HTTP sin estado. `save_version` crea la versión sin cambiar el borrador. `get_bot_status` omite dirección, saldo y alias de la cuenta. Origen comprobado contra `CLIENT_URL`; sin cabecera `Origin` se permite. 60 peticiones por minuto por concesión. Cada herramienta declara `securitySchemes` (también en `_meta`), `readOnlyHint`, `destructiveHint` y `openWorldHint` según lo que hace; falta de permiso → `_meta["mcp/www_authenticate"]`. Cuerpo máximo 1 MB. Toda escritura queda en `mcp_audit_log` sin código fuente.

- [ ] Tests que fallan con el cliente oficial del SDK: listar herramientas según permisos; ciclo crear → versionar → probar → consultar → decidir; token `read` no puede escribir; estrategia ajena → «no encontrada»; `Origin` ajeno → 403; no existe ninguna herramienta que active, cambie límites o claves.
- [ ] Implementar, pasar, commit `feat(mcp): strategy research tools`.

### Task 3: Ajustes y registro

**Files:** Create `client/src/pages/Settings/components/AgentAccessSection.jsx`, estilos y test. Modify `SettingsSidebar.jsx`, `client/src/pages/Lab/views/{VersionsView,ExperimentsView}.jsx`, `client/src/services/api.js`.

**Requisito previo:** maqueta en artifact.

- [ ] Tests que fallan: muestra la URL del MCP con botón de copiar e instrucciones para ChatGPT y Claude; lista las aplicaciones conectadas con permisos y último uso; revocar pide confirmación; versiones y decisiones de un agente muestran el nombre de la aplicación.
- [ ] Implementar, E2E a 1280 y 390 px, commit `feat(ui): manage agent access`.

### Task 4: Seguridad y entrega

- [ ] Revisión `security-review` del cambio. Prueba cruzada de dos usuarios sobre todas las herramientas.
- [ ] Escribir `docs/runbooks/strategy-lab-mcp.md`: conexión desde ChatGPT y Claude, revocación y rutas públicas (`/mcp`, `/.well-known/oauth-*`, `/oauth/*`). Comprobar desde fuera que responden y que el resto no cambia. Commit `docs(mcp): connection and exposure runbook`.
