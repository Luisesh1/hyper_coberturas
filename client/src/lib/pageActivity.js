/**
 * ¿Hay alguien mirando la página?
 *
 * Pausar solo con la pestaña oculta no basta: una ventana olvidada en otro
 * monitor, o detrás de otra, sigue "visible" para el navegador y seguía
 * consultando cada pocos segundos durante horas — saldos, órdenes, velas,
 * operaciones — sin que nadie leyera nada.
 *
 * La página cuenta como activa si la pestaña está visible Y hubo interacción
 * (ratón, teclado, rueda, toque, foco) en los últimos `IDLE_AFTER_MS`. Al
 * volver se avisa a los suscriptores para que refresquen enseguida, así que
 * quien vuelve ve datos frescos sin esperar al siguiente ciclo.
 *
 * Esto solo frena lo que dispara el NAVEGADOR. El motor del servidor (ticks de
 * cobertura y orquestadores) corre igual con la página cerrada.
 */

export const IDLE_AFTER_MS = 10 * 60_000;
const CHECK_EVERY_MS = 30_000;
const MOVE_THROTTLE_MS = 5_000;

const listeners = new Set();
let lastActivityAt = Date.now();
let active = true;
let installed = false;
let lastMoveAt = 0;

function isHidden() {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function compute(now = Date.now()) {
  return !isHidden() && now - lastActivityAt < IDLE_AFTER_MS;
}

function update(now = Date.now()) {
  const next = compute(now);
  if (next === active) return;
  active = next;
  listeners.forEach((fn) => {
    try { fn(next); } catch { /* un suscriptor roto no frena a los demás */ }
  });
}

function onActivity() {
  lastActivityAt = Date.now();
  update(lastActivityAt);
}

function onMove() {
  const now = Date.now();
  if (now - lastMoveAt < MOVE_THROTTLE_MS) return;
  lastMoveAt = now;
  onActivity();
}

function onVisibility() {
  // Volver a la pestaña es interacción: quien la abre quiere datos ya.
  if (!isHidden()) lastActivityAt = Date.now();
  update();
}

function install() {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  active = compute();
  const opts = { passive: true, capture: true };
  ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'].forEach((ev) => {
    window.addEventListener(ev, onActivity, opts);
  });
  window.addEventListener('pointermove', onMove, opts);
  window.addEventListener('focus', onActivity);
  document.addEventListener('visibilitychange', onVisibility);
  // El paso a inactivo no lo dispara ningún evento: hay que mirarlo.
  setInterval(() => update(), CHECK_EVERY_MS);
}

/** `true` si la pestaña está visible y alguien interactuó hace poco. */
export function isPageActive() {
  install();
  return active && compute();
}

/** `fn(active)` en cada cambio de estado. Devuelve la baja. */
export function subscribePageActivity(fn) {
  install();
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Solo para tests.
export function __resetPageActivityForTests({ lastActivity = Date.now() } = {}) {
  lastActivityAt = lastActivity;
  active = compute();
  update();
}
