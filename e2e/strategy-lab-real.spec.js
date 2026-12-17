const path = require('path');
const { spawn } = require('child_process');
const { test, expect } = require('@playwright/test');
const { expectFits, shot } = require('./helpers/lab-mock');

// Contra el servidor de verdad, con velas inventadas y sin salida a internet: crear, guardar
// versión, probar, decidir y comparar. Necesita una base desechable en BOTS_TEST_DATABASE_URL
// y el cliente compilado (E2E_DIST, por defecto client/dist).
const DIST = process.env.E2E_DIST || path.join(__dirname, '../client/dist');
const PORT = Number(process.env.E2E_LAB_PORT || 4793);

test.skip(!process.env.BOTS_TEST_DATABASE_URL, 'BOTS_TEST_DATABASE_URL no definido');
test.use({ baseURL: `http://127.0.0.1:${PORT}` });

let server;
let log = '';
test.beforeAll(async () => {
  server = spawn(process.execPath, [path.join(__dirname, 'helpers/lab-server.js'), DIST, String(PORT)], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [server.stdout, server.stderr]) stream.on('data', (chunk) => { log += chunk; });
  await expect.poll(() => { if (server.exitCode !== null) throw new Error(log.slice(-2000)); return log.includes('[lab-server]'); }, { timeout: 60_000 }).toBe(true);
});
test.afterAll(async () => {
  if (server.exitCode !== null) return;
  server.kill('SIGTERM');
  await new Promise((resolve) => { server.once('exit', resolve); });
});

test('crear, guardar versión, probar, decidir y comparar contra el servidor real', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const size = { touch: false };
  await page.goto('/');
  const { token, user } = await page.evaluate(async () => {
    const response = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'prueba', password: 'prueba-local' }) });
    return (await response.json()).data;
  });
  await page.evaluate(([t, u]) => { localStorage.setItem('hl_token', t); localStorage.setItem('hl_user', JSON.stringify(u)); }, [token, user]);

  // Crear
  await page.goto('/laboratorio');
  await page.getByRole('button', { name: /Nueva estrategia/ }).first().click();
  await page.getByLabel('Nombre').fill('Cruce de medias');
  await page.getByRole('button', { name: 'Crear y abrir el código' }).click();
  await expect(page.getByRole('heading', { name: 'Cruce de medias' })).toBeVisible();

  // Revisar y ensayar lo que aún no es una versión
  await page.getByRole('button', { name: 'Revisar código' }).click();
  await expect(page.getByText(/El código funciona|Señal/).first()).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Ensayar' }).click();
  await expect(page.getByTestId('backtest-chart')).toBeVisible({ timeout: 60_000 });

  // Probar el borrador: lo guarda como v1 y sigue la cola por WebSocket
  await page.getByRole('button', { name: 'Probar', exact: true }).click();
  await page.getByLabel(/Qué quieres comprobar/).fill('El cruce gana en una onda');
  await page.getByRole('dialog').getByRole('button', { name: 'Probar', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^Prueba \d+ · v1/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Operaciones', exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/^(Ganó|Perdió) /).first()).toBeVisible();
  await expectFits(page, size);
  await shot(page, 'real-prueba');
  await page.getByRole('button', { name: 'Ver en el precio' }).click();
  await expect(page.getByTestId('backtest-chart')).toBeVisible();

  // A la gráfica de TradingView y vuelta a la misma prueba
  const labUrl = page.url();
  await page.getByRole('link', { name: /Ver en gráfica/ }).first().click();
  await expect(page).toHaveURL(/\/trading-view/);
  const layer = page.getByRole('group', { name: 'Estrategias en la gráfica' }).getByRole('button', { name: /Cruce de medias/ }).first();
  await expect(layer).toContainText(/[1-9]\d* op\./, { timeout: 30_000 });
  await shot(page, 'real-grafica');
  await layer.click();
  await page.getByRole('link', { name: 'Abrir en el Laboratorio' }).click();
  await expect(page.getByRole('heading', { name: /^Prueba \d+ · v1/ })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(new URL(labUrl).pathname);

  // Decidir
  await page.getByRole('button', { name: 'Anotar decisión' }).click();
  await page.getByText('Seguir con esta versión').click();
  await page.getByLabel('¿Por qué?').fill('Merece otra prueba con más stop');
  await page.getByRole('button', { name: 'Guardar decisión' }).click();
  await expect(page.getByText(/Merece otra prueba con más stop/).first()).toBeVisible();

  // Otra prueba con un stop distinto, y la comparación dice qué cambia
  await page.getByRole('button', { name: '+ Nueva prueba' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Protecciones y costes').click();
  await dialog.getByLabel(/Stop loss/).fill('2');
  await dialog.getByRole('button', { name: 'Probar', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: /^Comparar la prueba/ })).toHaveCount(2, { timeout: 60_000 });
  for (const box of await page.getByRole('checkbox', { name: /^Comparar la prueba/ }).all()) await box.check();
  await page.getByRole('button', { name: 'Comparar', exact: true }).click();
  await expect(page.getByText(/Cambia .*stop loss/)).toBeVisible();
  await shot(page, 'real-comparar');

  // Todo sigue ahí al recargar, y la versión decidida se puede cargar en un bot
  await page.reload();
  await expect(page.getByText(/Cambia .*stop loss/)).toBeVisible();
  await page.getByRole('link', { name: /^Versiones/ }).click();
  await page.getByRole('button', { name: 'Decisiones', exact: true }).click();
  await expect(page.getByText(/Merece otra prueba con más stop/).first()).toBeVisible();
  await page.getByRole('link', { name: /^Despliegue/ }).click();
  await page.getByRole('button', { name: 'Cargar la v1 en una cuenta' }).click();
  await expect(page).toHaveURL(/\/laboratorio\/bots\?bot=nuevo&estrategia=\d+&version=\d+/);
  expect(errors).toEqual([]);
  expect(log).not.toMatch(/salida bloqueada/);
});
