# Fase 3: MCP — plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Que un agente pueda leer, versionar y probar estrategias en nombre de una persona, sin acceso a dinero ni claves.

**Architecture:** `/mcp` monta herramientas sobre los servicios de `lab/`, con tokens propios ajenos a la sesión web.

**Tech Stack, Global Constraints y contratos:** ver `2026-12-15-strategy-lab-00-integral.md`. Añade `@modelcontextprotocol/sdk`, en la versión estable que admita Zod 4.

**Spec:** `docs/superpowers/specs/2026-12-15-strategy-lab-design.md` (§7, §8)

## Review Focus

1. **Token de `/mcp` usado en `/api`:** 401 → Task 1.
2. **Usuario desactivado con token vigente:** deja de funcionar al momento → Task 1.
3. **Agente que guarda una versión mientras la persona edita:** no pisa su borrador → Task 2.
4. **Código o nombres con instrucciones para el agente:** se devuelven como datos en campos JSON, no mezclados con la guía → Task 2.
5. **El agente repite `run_experiment` tras un corte:** con la misma `idempotencyKey` devuelve el mismo experimento → Task 2.

### Task 1: Tokens

**Files:** Create la migración `api_tokens` (tabla, `mcp_audit_log`, `strategy_versions.created_by_token_id`, `strategy_decisions.created_by_token_id`), `server/src/repositories/api-tokens.repository.js`, `server/src/services/api-tokens.service.js`, `server/src/routes/api-tokens.routes.js`, `server/src/middleware/mcp-auth.middleware.js`, `server/test/api-tokens.test.js`.

**Interfaces:** `createToken(userId, { name, scopes, expiresInDays = 90 }) -> { token, record }` (`lab_` + 32 bytes en base64url; se guarda sha256), `verifyToken(raw) -> { userId, tokenId, scopes } | null`, `listTokens`, `revokeToken`. Permisos `read`, `research`, `propose`; este último no se ofrece hasta la fase 5.

- [ ] Tests que fallan: el valor se ve una vez y no está en la base; caducado, revocado o usuario inactivo → 401; JWT en `/mcp` → 401; token en `/api` → 401; caducidad máxima 365 días; el token no aparece en los logs.
- [ ] Implementar, pasar, commit `feat(auth): scoped personal tokens for agents`.

### Task 2: Servidor MCP

**Files:** Create `server/src/mcp/{index,tools,guide}.js`, `server/test/mcp.test.js`. Modify `server/src/app.js`, `nginx/nginx.dev.conf`, `nginx/nginx.prod.conf`.

**Interfaces:** herramientas `get_strategy_guide`, `list_strategies`, `get_strategy`, `get_version`, `diff_versions`, `get_experiment`, `compare_runs`, `get_bot_status` (`read`); `create_strategy`, `save_version`, `validate_strategy`, `run_experiment`, `cancel_experiment`, `record_decision` (`research`). `run_experiment` devuelve `{ experimentId, status, labUrl, chartUrl }`.

**Decisiones:** Streamable HTTP sin estado. `save_version` crea la versión sin cambiar el borrador. `get_bot_status` omite dirección, saldo y alias de la cuenta. Origen comprobado contra `CLIENT_URL`; sin cabecera `Origin` se permite. 60 peticiones por minuto por token. Cuerpo máximo 1 MB. Toda escritura queda en `mcp_audit_log` sin código fuente.

- [ ] Tests que fallan con el cliente oficial del SDK: listar herramientas según permisos; ciclo crear → versionar → probar → consultar → decidir; token `read` no puede escribir; estrategia ajena → «no encontrada»; `Origin` ajeno → 403; no existe ninguna herramienta que active, cambie límites o claves.
- [ ] Implementar, pasar, commit `feat(mcp): strategy research tools`.

### Task 3: Ajustes y registro

**Files:** Create `client/src/pages/Settings/components/AgentAccessSection.jsx`, estilos y test. Modify `SettingsSidebar.jsx`, `client/src/pages/Lab/views/{VersionsView,ExperimentsView}.jsx`, `client/src/services/api.js`.

**Requisito previo:** maqueta en artifact.

- [ ] Tests que fallan: crear muestra el token una vez con botón de copiar y las instrucciones para Claude Code; revocar pide confirmación; versiones y decisiones de un agente muestran el nombre del token.
- [ ] Implementar, E2E a 1280 y 390 px, commit `feat(ui): manage agent access`.

### Task 4: Seguridad y entrega

- [ ] Revisión `security-review` del cambio. Prueba cruzada de dos usuarios sobre todas las herramientas.
- [ ] Escribir `docs/runbooks/strategy-lab-mcp.md`: conexión, revocación y excepción de Authelia solo para `/mcp`. No aplicarla. Commit `docs(mcp): connection and exposure runbook`.
