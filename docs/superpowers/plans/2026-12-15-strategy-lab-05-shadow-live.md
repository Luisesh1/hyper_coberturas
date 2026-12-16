# Fase 5: sombra y real — plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Pasar una versión probada a sombra y, con aprobación de una persona, a una cuenta real.

**Architecture:** La sombra usa el simulador de la fase 4 con precios en vivo. El paso a real comprueba requisitos, deja constancia y crea un bot nuevo con límites.

**Tech Stack, Global Constraints y contratos:** ver `2026-12-15-strategy-lab-00-integral.md`.

**Spec:** `docs/superpowers/specs/2026-12-15-strategy-lab-design.md` (§6, §7, §10)

## Review Focus

1. **Servidor parado varias velas:** la sombra las procesa en orden sin saltarse ninguna → Task 1.
2. **Aprobar dos veces o con datos cambiados:** un solo bot, y los requisitos se comprueban otra vez → Task 3.
3. **Pérdida diaria superada con posición abierta:** deja de abrir, pero puede cerrar → Task 4.
4. **Cambio de día UTC con posición abierta:** el límite se calcula sobre el capital de las 00:00 → Task 4.
5. **SL ejecutado a la vez que un cierre por señal:** no abre la posición contraria → Task 5.

### Task 1: Bots en sombra

**Files:** Create la migración `bot_modes` (`mode`, `shadow_state_json`, `shadow_equity_usd`, `source_shadow_id`, `gate_exempt_reason`; cuenta nullable con `CHECK (mode = 'shadow' OR hyperliquid_account_id IS NOT NULL)`), `server/src/services/lab/shadow-runtime.js`, `server/test/shadow-runtime.test.js`. Modify `bot.registry.js`, `bots.service.js`, `bots.repository.js` (`LEFT JOIN` de cuentas), `wsServer.js`.

**Interfaces:** `startShadow(userId, { versionId, config, equityUsd, tokenId? }) -> Bot`, `stopShadow(userId, botId)`, `operationsFromShadow(bot) -> Operation[]`.

- [ ] Tests que fallan: nunca llama a `getTradingService`; sexta sombra → 400; reinicio conserva posición y estado; seis velas perdidas se procesan en orden; un hueco irrecuperable queda marcado y no cuenta como evidencia.
- [ ] Implementar, pasar, commit `feat(lab): shadow bots`.

### Task 2: Requisitos

**Files:** Create la migración `lab_policy`, `server/src/services/lab/gates.service.js`, `server/test/lab-gates.test.js`.

**Interfaces:** `evaluateGates(userId, { versionId, asset, timeframe, accountId }) -> { ready, gates: [{ id: 'backtest' | 'shadow' | 'account', passed, waivable, current, required, detail }] }`. Valores: 30 operaciones, 30 % reservado con neto positivo, 14 días, 10 operaciones cerradas, 5 sombras. Los cambia un `superuser` en Ajustes.

- [ ] Tests que fallan en cada frontera (29/30, 13 días 23 h); evidencia de otro activo, temporalidad o versión no vale; funding incompleto no vale; cuenta no admite excepción.
- [ ] Implementar, pasar, commit `feat(lab): evidence gates`.

### Task 3: Solicitud y aprobación

**Files:** Create la migración `live_requests`, `server/src/services/lab/live-requests.service.js`, `server/test/live-requests.test.js`. Modify `lab.routes.js`, `bots.service.js`, `bot.registry.js`.

**Interfaces:** `proposeLive(userId, { shadowId, config, note, tokenId? })`; `approveLive(userId, requestId, { accountId, sizeUsd, leverage, maxDailyLossUsd, waiverReason?, confirm: true }) -> Bot`; `rejectLive(userId, requestId, reason)`. Solicitud vigente 7 días.

**Decisiones:** aprobar exige sesión web. En una transacción: bloquea la solicitud, repite los requisitos, reserva la cuenta, crea el bot `live` sin posición y escribe la decisión `real` o `excepcion`. Los bots anteriores al Laboratorio llevan `gate_exempt_reason = 'pre_lab'` y la pierden al cambiar de versión. Activar o crear un bot `live` por la ruta antigua exige los mismos requisitos.

- [ ] Tests que fallan: aprobar dos veces → un bot; sin requisitos y sin motivo → 400; la ruta antigua no los esquiva; con token → 401.
- [ ] Implementar, pasar, commit `feat(lab): human approval for live trading`.

### Task 4: Límites del operador

**Files:** Create `server/src/services/lab/risk-limits.js`, `server/test/risk-limits.test.js`. Modify `live-operator.js`, `bots.repository.js` (`max_size_usd`, `max_leverage`, `max_daily_loss_usd`, `day_start_equity`, `day_start_at`).

**Interfaces:** `checkLimits({ bot, action, equity, now }) -> { allowed, reason? }`.

**Decisiones:** la pérdida diaria suma lo realizado y lo abierto del bot desde las 00:00 UTC. Reducir, cerrar y proteger siempre se permite. Se reanuda al día siguiente.

- [ ] Tests que fallan para cada límite y las líneas 3 y 4 de Review Focus. Implementar, commit `feat(bots): enforce trading limits`.

### Task 5: SL/TP huérfanos

- [ ] **Parada:** confirmar en testnet, con permiso y clave del usuario, si un SL/TP queda vivo tras cerrar por señal. Sin eso, esta tarea queda sin hacer y así se informa.
- [ ] Si se confirma: cancelar por `bot_orders` solo los del bot tras confirmar que está plano; test con exchange falso, incluida la línea 5 de Review Focus. Commit `fix(bots): cancel own protections after closing`.

### Task 6: Vista Despliegue

**Requisito previo:** maqueta en artifact.

**Files:** Modify `client/src/pages/Lab/views/DeployView.jsx`; create `client/src/pages/Lab/components/{GateList,ShadowPanel,LiveRequestSheet}.jsx` y tests.

- [ ] Tests que fallan: cada requisito muestra lo conseguido y lo que falta; la excepción exige motivo; la confirmación enseña cuenta, activo, tamaño, apalancamiento y pérdida máxima; sombra y real se distinguen por texto.
- [ ] Implementar, E2E a 1280 y 390 px con exchange falso, commit `feat(ui): shadow and live deployment`.

### Task 7: Herramientas MCP de despliegue

- [ ] Añadir `start_shadow` y `stop_shadow` (`research`), `propose_live` (`propose`). Test: ninguna puede crear ni activar un bot `live`. Commit `feat(mcp): shadow and live proposals`.

### Task 8: Sombra y real en la gráfica

- [ ] Endpoint `GET /api/bots/:id/operations` y capas `shadow` y `live` con actualización por WebSocket. Tests: en real se usan precio y hora del fill; un fill nuevo actualiza sin mover la vista; reconectar no duplica. E2E y commit `feat(tradingview): shadow and live operations`.

### Task 9: Cierre

- [ ] `security-review` del conjunto, `npm run check`, E2E completo, runbook de operación y nota del vault. Commit `docs: strategy lab operations`.
