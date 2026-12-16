# Fase 2: cola, registro y gráfica — plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Guardar cada prueba y decisión, y ver la operativa sobre el precio.

**Architecture:** La cola vive en Postgres y un trabajador del servidor la vacía con el ejecutor. `Operation` alimenta listas y gráfica.

**Tech Stack, Global Constraints y contratos:** ver `2026-12-15-strategy-lab-00-integral.md`.

**Spec:** `docs/superpowers/specs/2026-12-15-strategy-lab-design.md` (§5, §9, §10)

## Review Focus

1. **Cancelar mientras corre:** no debe acabar como `completed` → Task 3.
2. **Resultado tardío de una reserva vencida:** no pisa al del nuevo intento → Task 3.
3. **Periodo con menos historia de la pedida:** se muestra el rango real → Task 2.
4. **Cambiar de activo con una simulación en marcha:** el resultado viejo no se pinta en la gráfica nueva → Task 7.
5. **Replay con operación que cierra después del corte:** se ve abierta y sin resultado → Task 6.

### Task 1: Tablas y repositorios

**Files:** Create la migración `lab_experiments` (siguiente número libre), `server/src/repositories/{experiments,candle-sets,strategy-decisions}.repository.js`, `server/test/experiments.repository.test.js`.

**Interfaces:** Tablas `experiments`, `experiment_runs`, `candle_sets (fingerprint UNIQUE, asset, timeframe, datasource, from_ms, to_ms, candles_gz)`, `strategy_decisions` (trigger de solo añadir). Columnas de reserva en `experiment_runs`: `attempts`, `lease_token`, `lease_until`. Produces `claimNextRun({ now, leaseMs }) -> Run | null`, `renewLease(runId, token)`, `finishRun(runId, token, payload) -> boolean`, `cancelExperiment(userId, id)`.

**Decisiones:** `claimNextRun` usa `FOR UPDATE SKIP LOCKED` y elige al usuario atendido hace más tiempo. Toda escritura final compara `lease_token`. Un intento cuenta al reclamar; tras el tercero vencido pasa a `failed`.

- [ ] Tests que fallan (Postgres temporal): dos trabajadores no reclaman lo mismo; usuario A con 50 y B con 1 → B entra en segundo lugar; reserva vencida se recupera; `finishRun` con token viejo devuelve `false`; editar una decisión falla.
- [ ] Implementar, pasar, commit `feat(lab): durable experiment storage`.

### Task 2: Datos y simulación reproducible

**Files:** Create `server/src/services/lab/{candle-sets.service,simulation.service}.js`, `server/test/lab-simulation.test.js`. Modify `strategy-engine.core.js` (`warmupBars`), `marketdata-providers/hyperliquid.provider.js`, `backtesting.service.js`.

**Interfaces:** Produces `loadCandleSet({ asset, timeframe, datasource, from, to, warmupBars }) -> { id, fingerprint, candles, actualFrom, actualTo, warmupBars, partial }`; `simulate({ version, config, candleSet, lane, overlayRequests }) -> { metrics, operations, equitySeries, overlays, engineVersion, actualFrom, actualTo }`. `ENGINE_VERSION = 'legacy-1'`.

**Decisiones:** `warmupBars` 300; esas velas se ven pero no se evalúan ni cuentan. El proveedor de Hyperliquid pagina por ventanas y elimina duplicados; si la API no devuelve nada más antiguo, `partial: true`. Máximo 20.000 velas. Los benchmarks se calculan aparte y su fallo no invalida la prueba. Las velas sin cerrar se excluyen.

- [ ] Tests que fallan: primera evaluación en la vela 301; misma huella y versión → resultado idéntico; historia corta → `partial` y rango real; sin huecos ni duplicados entre páginas; 20.001 → 400; benchmark fallido → resultado con `benchmarks.error`.
- [ ] Implementar, pasar, commit `feat(lab): reproducible simulations with shared warm-up`.

### Task 3: Trabajador y servicio de experimentos

**Files:** Create `server/src/services/lab/{experiments.service,experiment-worker.service,lab-retention.service}.js`, `server/test/{experiments.service,experiment-worker}.test.js`. Modify `server/src/bootstrap/infra.js`, `server/src/config/index.js`.

**Interfaces:** Produces `createExperiment(userId, { versionId? | strategyId?, hypothesis, kind, config, params? }) -> Experiment`, `getExperiment`, `listExperiments(userId, { strategyId?, status?, cursor? })`, `cancelExperiment`, `compareRuns(userId, runIds)`. Worker `start()`, `stop()`. Evento WebSocket `lab_event`.

**Decisiones:** `config.lab = { maxPendingPerUser: 20, maxCombinations: 200, maxCandles: 20000, concurrency: 2, leaseMs: 60000, maxAttempts: 3, retentionDays: 180 }`, configurable por entorno. Con `strategyId` guarda antes la versión del borrador. Solo Hyperliquid. `RUNNER_UNAVAILABLE` devuelve el trabajo a la cola sin gastar intento. Un error del script termina en `failed` sin reintentar. `kind` acepta solo `single` hasta la fase 4. La poda quita velas y operaciones, nunca métricas ni decisiones.

- [ ] Tests que fallan: el experimento 21 → 429; reinicio a mitad → una sola finalización; cancelar en marcha → `cancelled`; datasource `binance` → 400; ajeno → 404.
- [ ] Implementar, pasar, commit `feat(lab): run experiments from a durable queue`.

### Task 3b: Backtests que se adaptan a la máquina

**Files:** Create `server/src/strategy-runner/governor.js`, `server/test/strategy-runner.governor.test.js`. Modify `strategy-runner/{run-job,server}.js`, `lab/experiment-worker.service.js`, `lab/simulation.service.js`, los dos compose.

**Interfaces:** Produces `createGovernor({ readMemory, readPressure, now, config }) -> { mode(), slots(), onChange(fn) }` con `mode` en `normal | ahorro | espera`; `/health` del ejecutor añade `{ mode, reason }`.

**Decisiones:**
- Vive en el ejecutor de `interactive,batch`; el de bots en real (`live`) nunca se regula ni se congela.
- Lee `MemAvailable` de `/proc/meminfo` y `/proc/pressure/{cpu,memory}` (de la máquina, no del contenedor). Sin `/proc/pressure`, usa `/proc/loadavg` entre núcleos. Si no puede leer nada, `ahorro`.
- Valores iniciales, configurables por entorno: reserva libre para el resto 512 MB; `ahorro` si cabe un solo trabajo más o presión de CPU > 20 %; `espera` si queda menos que la reserva o presión > 50 %. Para volver a un modo más rápido hacen falta 15 s seguidos de margen.
- En `espera`, los hijos `batch` se congelan con `SIGSTOP` y siguen con `SIGCONT`; el plazo cuenta solo tiempo activo. Congelar libera CPU, no memoria: si la memoria sigue bajando 30 s, se cancela el más reciente y vuelve a la cola sin gastar intento.
- `interactive` pasa por delante de `batch`.
- Prueba idéntica (versión, configuración, huella de velas y `ENGINE_VERSION`) → se reutiliza el resultado, con aviso y opción de repetir.
- Los barridos guardan métricas; operaciones y curva se recalculan al abrir una combinación.

- [ ] Tests que fallan (lecturas simuladas): cada transición y sus 15 s; congelado no vence el plazo; `live` no se ve afectado; sin `/proc/pressure`; memoria que sigue bajando → a la cola sin gastar intento; resultado idéntico con y sin congelaciones; repetición reutilizada.
- [ ] Ensayo aislado en Docker con 2 GB y 1 CPU y con 4 GB y 4 CPU (el servidor del usuario): 10 backtests de 20.000 velas con el ejecutor `live` evaluando cada segundo. El percentil 95 de `live` no debe subir más de un 20 % y no debe morir ningún proceso por memoria. Anotar tiempos.
- [ ] Commit `feat(lab): adapt backtests to available resources`.

### Task 4: API y decisiones

**Files:** Create `server/src/routes/lab.routes.js`, `server/src/schemas/lab.schema.js`, `server/src/services/lab/decisions.service.js`, `server/test/lab.routes.test.js`. Modify `server/src/routes/index.js`, `client/src/services/api.js` (`labApi`).

**Interfaces:** `/api/lab`: `POST|GET /experiments`, `GET /experiments/:id`, `POST /experiments/:id/cancel`, `GET /runs/:id`, `POST /runs/compare`, `POST|GET /strategies/:id/decisions`, `POST /simulate`. `recordDecision(userId, { versionId, decision, reason, experimentIds, tokenId? })`.

**Decisiones:** en esta fase una decisión puede ser `continuar` o `descartar`; `reason` de 3 a 2.000 caracteres. `/simulate` usa el carril `interactive`, una activa por usuario (409 si hay otra), admite cualquier fuente y no guarda nada.

- [ ] Tests de contrato, dueño y validación; commit `feat(lab): experiments and decisions API`.

### Task 5: Pantalla Laboratorio

**Files:** Create `client/src/pages/Lab/{LabPage.jsx,LabPage.module.css}`, `client/src/pages/Lab/views/{CodeView,VersionsView,ExperimentsView,DeployView}.jsx`, `client/src/pages/Lab/components/*`, `client/src/pages/Lab/hooks/*` y tests; `e2e/strategy-lab.spec.js`. Modify `client/src/App.jsx`. Extraer de StrategyStudio, Backtesting y Bots lo que se reutilice.

**Requisito previo:** maqueta en artifact.

**Interfaces:** rutas `/laboratorio`, `/laboratorio/:strategyId/:view` con `view` en `codigo|versiones|experimentos|despliegue`. `/estrategias`, `/backtesting` y `/bots` redirigen conservando la selección.

- [ ] Tests que fallan: crear, versionar, probar y decidir sin salir; el árbol se coloca en la versión seleccionada; salir con borrador sin guardar avisa; recargar conserva vista y cola; comparar muestra si periodo o datos difieren.
- [ ] Implementar. Retirar `backtest-queue.service.js` y el historial en `localStorage` cuando ninguna pantalla los use.
- [ ] E2E a 1280 y 390 px; commit `feat(ui): unified strategy lab`.

### Task 6: Dibujo de operaciones

**Files:** Create `client/src/features/strategy-trades/{tradeModel,TradesPrimitive,useTradeLayer}.js`, `TradeCard.jsx` y tests. Modify `client/src/components/Backtesting/BacktestChartPanel.jsx`.

**Interfaces:** `buildTradeShapes({ operations, candles, timeframe, cutoffMs }) -> { markers, links, riskLines, timeline }`; `useTradeLayer({ chartRef, seriesRef, layers, candles, cutoffMs })`; `TradeCard({ operation, onPrev, onNext })`.

- [ ] Tests que fallan: largo ▲ bajo la vela y corto ▼ sobre ella; dos salidas → dos marcas y dos enlaces; un evento de 15m cae en la vela de 1h que lo contiene; con corte anterior al cierre, sin salida, resultado ni motivo; hora fuera del rango no crea marca; pérdida con signo y texto.
- [ ] Implementar con `attachPrimitive` y `createSeriesMarkers`; commit `feat(charts): draw strategy operations`.

### Task 7: Capas de estrategia en TradingView

**Files:** Create `client/src/pages/TradingView/strategyLayers/{StrategyPicker,StrategyChips}.jsx`, `strategyLayers/{useStrategyLayers,layerModel}.js` y tests; `e2e/tradingview-strategies.spec.js`. Modify `TradingViewPage.jsx`, `components/MobileTabBar.jsx`, `multi/{MultiTimeframePage,SyncedChart}.jsx`.

**Requisito previo:** maqueta en artifact.

**Interfaces:** `Layer = { id, origin: 'simulation' | 'experiment' | 'shadow' | 'live', versionId, asset, datasource, timeframe, from, to, color, visible, status, operations }`.

- [ ] Tests que fallan: la cuarta capa se rechaza con motivo; desplazar no llama a `/simulate`; «Ampliar rango» sí; cambiar de activo descarta la respuesta pendiente; experimento de BTC en gráfica de ETH ofrece abrir BTC; fuente distinta de Hyperliquid muestra aviso; ocultar no borra; la simulación conserva su temporalidad.
- [ ] Implementar simulación y experimento, en gráfica simple y Multi-TF. «Ver en gráfica» desde el Laboratorio con parámetros de URL.
- [ ] E2E a 1280 y 390 px, incluido Replay; commit `feat(tradingview): load strategies on the chart`.
