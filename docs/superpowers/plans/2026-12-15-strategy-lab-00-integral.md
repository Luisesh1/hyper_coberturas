# Laboratorio de estrategias — plan integral

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Este archivo fija lo común; cada fase tiene su plan con las tareas. Lee este archivo, el de tu fase y el diseño.

**Goal:** Que una misma versión de estrategia recorra backtest, sombra y real, con registro de decisiones, acceso para agentes por MCP y operativa visible en TradingView.

**Architecture:** Una versión inmutable une editor, pruebas y bots. Un ejecutor sin red ni secretos corre el código; el servidor valida sus resultados y es el único que firma. Postgres guarda cola, resultados y decisiones.

**Tech Stack:** Node 22, Express 4, PostgreSQL 16, `node:test`; React 18, Vite, Vitest, `lightweight-charts` 5; Playwright contra Docker.

**Spec:** `docs/superpowers/specs/2026-12-15-strategy-lab-design.md`

## Planes

| Fase | Archivo | Entrega |
|---|---|---|
| 1A | `2026-12-15-strategy-lab-01-gaps.md`, tareas 1-6 | Ejecutor aislado, motor rápido, testnet, informe de cuentas |
| 1B | mismo archivo, tareas 7-13 | Versiones, cuentas con un solo uso, archivado, ejecuciones |
| 2 | `2026-12-15-strategy-lab-02-experiments-chart.md` | Cola, registro, Laboratorio y gráfica |
| 3 | `2026-12-15-strategy-lab-03-mcp.md` | MCP y tokens |
| 4 | `2026-12-15-strategy-lab-04-contract-v2.md` | Contrato v2, paridad, barridos |
| 5 | `2026-12-15-strategy-lab-05-shadow-live.md` | Sombra, requisitos, real |

Se ejecutan en orden.

## UX aprobada

El usuario aprobó la maqueta el 2026-12-15: `docs/superpowers/mockups/2026-12-15-strategy-lab.html`. Es la referencia visual de todas las tareas de pantalla; no hace falta otra maqueta salvo que algo no esté en ella. Su código de estrategia de ejemplo es ilustrativo: manda el plan 04.

- «Laboratorio» sustituye en el menú a Backtesting y Bots, e incluye el editor de estrategias. Laboratorio, Bots y Config no muestran el panel lateral de precios.
- Pasar a real o actualizar un bot real sin cumplir los requisitos exige un motivo de al menos 20 caracteres.
- En móvil, «Estrategias» es el séptimo botón de la barra de TradingView.
- «Real» en rojo sólido y «Sombra» con borde violeta, siempre con la palabra. Ganadoras con línea continua y perdedoras discontinua, con signo y texto.
- En la interfaz se dice «prueba» para un experimento concreto y «clave» para un token de agente.
- Por corregir al construirla: con tres capas, las etiquetas de la gráfica no deben encimarse. Multi-TF no está en la maqueta, pero sí en el alcance.

## Puntos de parada: los decide el usuario

1. Fusionar 1A a `main` (despliega solo).
2. Revisar el informe de cuentas mixtas en producción y aprobar fusionar 1B. **1B pausa bots de cuentas mixtas.**
3. Fusionar cada una de las fases 2 a 5.
4. La excepción de Authelia para `/mcp`.
5. Cualquier orden en testnet o mainnet, y las claves que necesite.

## Global Constraints

- Worktree `~/Documentos/CODE/testbotCobertura-lab`, rama `feat/strategy-lab`. Nunca cambiar de rama en el checkout principal. No hacer push ni fusionar.
- No leer ni imprimir `.env`. No borrar volúmenes ni datos. No enviar órdenes reales.
- Node 22. Migraciones numeradas en `server/src/db/migrations/`; la siguiente libre es **052**: comprobarlo antes de crear cada una.
- Nada de `ON DELETE CASCADE` en tablas nuevas.
- Toda consulta filtra por `user_id`; un recurso ajeno responde 404, igual que uno inexistente. Sin acceso ampliado de `superuser`.
- Errores con las clases de `server/src/errors/app-error.js`. Textos en español.
- UI: sistema de diseño existente (`client/src/styles/tokens.css`), diseño propio para 390 px, objetivos táctiles de 44 px, estados vacío, cargando y error. Ganar o perder nunca se indica solo con color.
- Servidor: `cd server && node --test test/<archivo>`; todo: `npm test`; `npm run lint`. Cliente: `cd client && npx vitest run <archivo>`; `npm run lint`; `npm run build`. Raíz: `npm run check:architecture` y `npm run check:hotspots`. E2E contra Docker en `localhost:5174`.
- Commits en inglés con prefijo convencional y la línea `Co-Authored-By` de la sesión.

## Contratos compartidos

- `VersionContent = { scriptSource, params, indicators: [{ slug, scriptSource }], contract: 'legacy' | 'v2' }`
- `StrategyVersion = { id, strategyId, number, parentVersionId, changeNote, contentHash, createdAt, createdBy, ...VersionContent }`
- `RunConfig = { asset, timeframe, datasource, from, to, sizingMode, sizeUsd, pctEquity, leverage, marginMode, stopLossPct, takeProfitPct, feeBps, slippageBps }`
- `Operation = { id, side, entry: { time, price, reason }, exits: [{ time, price, qty, reason, pnl }], qty, stop: [{ from, to, price }], takeProfit: [{ from, to, price }], fees, funding, pnl, status: 'open' | 'closed' }`. Backtest, sombra y real se convierten a este formato en `server/src/services/lab/operations.js`; la gráfica y las listas solo conocen este.
- Estados de experimento: `pending`, `running`, `completed`, `failed`, `cancelled`.

## Cobertura del diseño

| Diseño | Tareas |
|---|---|
| §1 Cuentas | 1.6, 1.10, 1.12 |
| §2 Ejecutor | 1.1, 1.2, 1.3 |
| §3 Versiones | 1.7, 1.8, 1.9, 2.5 |
| §4 Contrato y paridad | 4.1 a 4.5 |
| §5 Cola y registro | 2.1 a 2.4, 4.6 |
| §6 Sombra y real | 1.11, 5.1 a 5.6 |
| §7 MCP | 3.1 a 3.4, 5.7 |
| §8 Privacidad | 1.13, 3.4 |
| §9 Pantallas | 1.12, 2.5, 3.3, 5.6 |
| §10 Gráfica | 2.6, 2.7, 5.8 |
