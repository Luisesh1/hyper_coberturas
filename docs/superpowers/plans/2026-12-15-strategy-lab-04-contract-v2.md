# Fase 4: contrato v2 y paridad — plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Dar más libertad al escribir estrategias, con el mismo comportamiento en prueba y en real.

**Architecture:** La estrategia devuelve intenciones; un reductor puro las convierte en acciones y cada ejecutor (histórico, sombra, Hyperliquid) las aplica.

**Tech Stack, Global Constraints y contratos:** ver `2026-12-15-strategy-lab-00-integral.md`.

**Spec:** `docs/superpowers/specs/2026-12-15-strategy-lab-design.md` (§4, §5)

## Review Focus

1. **Vela de 1h aún abierta al evaluar 15m:** no es visible → Task 2.
2. **Invertir cuando falla la reapertura:** el bot queda plano y registrado, no en un estado supuesto → Task 4.
3. **`state` enorme o no serializable:** se rechaza con un mensaje claro → Task 2.
4. **Bot antiguo que de pronto haría salidas parciales:** conserva `legacy` hasta que una persona lo actualice → Task 4.
5. **Combinación de barrido con parámetros fuera de rango:** se rechaza al crear, no a mitad → Task 6.

### Task 1: Intenciones y reductor

**Files:** Create `server/src/strategy-runner/contract/{intents,reducer,legacy-adapter}.js`, `server/test/strategy-intents.test.js`.

**Interfaces:**
- `Intent = { kind: 'open', side, size?: { usd } | { equityPct }, stop?, takeProfit?, reason } | { kind: 'close', fraction?: 0-1, reason } | { kind: 'reverse', side, size?, reason } | { kind: 'protect', stop?, takeProfit?, reason }`
- `reduceIntents(position, intents, sizing) -> { actions, rejected }`; `actions` en `open|reduce|close|set_protection`.
- `legacyToIntents(signal, position) -> Intent[]`, incluidos `sizeMultiplier`, `partialTarget`, `partialPercent` y `breakEvenAfterPartial`.

- [ ] Tests que fallan: `open` con posición del mismo lado → rechazada `same_side`; `fraction: 0.5` dos veces en una vela → 75 % cerrado; SL del lado equivocado → rechazada; invertir = cerrar y abrir; tabla de casos del adaptador.
- [ ] Implementar, pasar, commit `feat(strategies): intent contract and pure reducer`.

### Task 2: API v2 de la estrategia

**Files:** Create `server/src/strategy-runner/contract/{runtime-v2,params,series-view}.js`, `server/test/strategy-v2.test.js`. Modify `strategy-engine.core.js`, `run-job.js`, `schemas.js`.

**Interfaces:** el módulo exporta `data: { extra: [{ asset?, timeframe }], warmup? }`, `params: { nombre: { type: 'number'|'integer'|'boolean'|'choice', default, min?, max?, step?, options? } }`, `plots: { nombre: { pane, color? } }`, `onBar(ctx) -> Intent[]`. `ctx = { bar, candles(limit, ref?), indicators, position, equity, barsSinceEntry, params, state, plot(nombre, valor) }`. Trabajo `describe -> { contract, data, params, plots }`.

**Decisiones:** hasta 4 series extra; `warmup` de 1 a 2.000; `state` JSON de 16 KB; hasta 10 líneas; una serie superior solo muestra velas con `closeTime <=` cierre actual.

- [ ] Tests que fallan para cada límite y para la vela superior abierta; un módulo con `evaluate` se detecta como `legacy`; `state` pasa de vela a vela.
- [ ] Implementar, pasar, commit `feat(strategies): v2 authoring contract`.

### Task 3: Simulador común y funding

**Files:** Create `server/src/strategy-runner/simulator.js`, `server/src/services/lab/funding.service.js`, `server/test/{simulator,lab-funding}.test.js`. Modify `strategy-engine.core.js`, `simulation.service.js`, `hyperliquid.service.js` (`getFundingHistory`).

**Interfaces:** `createSimulator({ sizing, costs }) -> { onCandle(candle), apply(actions, candle), snapshot(), restore(snapshot) }`, usado también por la sombra. `loadFunding({ asset, from, to }) -> { rates: [{ time, rate }], complete }`. El resultado añade `funding: { total, complete }`. `ENGINE_VERSION = 'intents-1'`.

- [ ] Tests que fallan: los cuatro casos del golden dan el mismo resultado con funding 0; un largo con tasa positiva paga; falta una hora → `complete: false`; restaurar a mitad da el mismo final.
- [ ] Implementar, pasar, commit `feat(lab): shared simulator with funding`.

### Task 4: Operador de bots

**Files:** Create `server/src/services/lab/live-operator.js`, `server/test/live-operator.test.js`. Modify `bot.service.js`, `bots.service.js`, `bots.repository.js`; migración con `bot_instances.strategy_state_json`, `sizing_mode`, `pct_equity`.

**Interfaces:** `executeActions({ bot, actions, candle, trading }) -> { results, managedPosition }`.

**Decisiones:** `execution_profile = 'legacy'` conserva `applySignal`. Los bots creados o actualizados por una persona pasan a `parity`, y la pantalla lo avisa antes. La orden lleva un `cloid` derivado de bot, `candle.closeTime` y posición de la acción. Con resultado incierto se consulta el exchange antes de reintentar.

- [ ] Tests que fallan: parcial real con `reduceOnly` y redondeo al paso del activo; parcial menor que el mínimo → rechazada y registrada; reiniciar en la misma vela no duplica; un bot `legacy` hace las mismas llamadas que antes; inversión con apertura fallida queda plano.
- [ ] Implementar, pasar, commit `feat(bots): execute shared intents`.

### Task 5: Prueba de paridad

**Files:** Create `server/test/strategy-parity.test.js`.

- [ ] Con 1.000 velas y las estrategias del golden más dos `v2`, comparar intenciones y acciones entre histórico, simulador vela a vela y operador con un exchange falso que ejecuta al mismo precio. Deben ser idénticas. Commit `test(strategies): parity across executors`.

### Task 6: Barridos y walk-forward

**Files:** Create `server/src/services/lab/{sweeps,walk-forward}.js`, `client/src/pages/Lab/components/{SweepForm,SweepResults}.jsx` y tests. Modify `experiments.service.js`, `experiment-worker.service.js`, `mcp/tools.js`.

**Interfaces:** `expandSweep(paramsSchema, ranges) -> Params[]` (máximo 200); `buildWindows({ from, to, trainPct: 70, windows }) -> [{ train, test }]`.

**Decisiones:** el último 30 % del periodo queda reservado: un barrido no lo usa y la pantalla lo dice. «Crear versión» congela la combinación elegida. Walk-forward elige en entrenamiento por beneficio neto y solo informa de la prueba.

- [ ] Tests que fallan: 201 → 400; ninguna vela del tramo reservado llega al ejecutor en un barrido; ventanas de prueba sin solapes; cancelar conserva lo terminado.
- [ ] Implementar, pasar, E2E, commit `feat(lab): sweeps and walk-forward`.

### Task 7: Editor y guía

- [ ] Plantillas `v2` (cruce de medias, ruptura con parcial, dos temporalidades), formulario generado desde `params`, guía en el editor y en `get_strategy_guide` desde una sola fuente `server/src/strategy-runner/contract/guide.js`. Cada plantilla se valida y simula en un test. Commit `feat(lab): v2 templates and guide`.
