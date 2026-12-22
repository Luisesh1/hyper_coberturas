const { test, expect } = require('@playwright/test');
const { expectFits, shot } = require('./helpers/lab-mock');

// Barridos y walk-forward contra un servidor de verdad (E2E_BASE_URL): el de
// e2e/helpers/lab-server.js, en su contenedor, con velas inventadas, sin exchange ni
// salida a internet. Se lanza a mano: E2E_SWEEPS=1.
test.skip(!process.env.E2E_SWEEPS, 'E2E_SWEEPS no definido');

async function signIn(page, theme) {
  await page.goto('/');
  const { token, user } = await page.evaluate(async () => {
    const response = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'prueba', password: 'prueba-local' }) });
    return (await response.json()).data;
  });
  // El tema es el de la aplicación (hlbot_theme), no el del sistema.
  await page.evaluate(([t, u, th]) => {
    localStorage.setItem('hl_token', t);
    localStorage.setItem('hl_user', JSON.stringify(u));
    localStorage.setItem('hlbot_theme', th);
  }, [token, user, theme]);
}

/** En el teléfono, el detalle tapa la lista: se vuelve a ella para lanzar otra. */
async function newTest(page) {
  const back = page.getByRole('button', { name: /Todas las pruebas/ });
  if (await back.isVisible()) await back.click();
  await page.getByRole('button', { name: /Nueva prueba/ }).first().click();
}

for (const { width, height, scheme } of [{ width: 390, height: 844, scheme: 'light' }, { width: 320, height: 640, scheme: 'dark' }]) {
  test(`barrido y walk-forward a ${width} px (${scheme}): reservado, resultados y «Crear versión»`, async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: scheme });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const size = { touch: true };
    await signIn(page, scheme);

    await page.goto('/laboratorio');
    await page.getByRole('button', { name: /Nueva estrategia/ }).first().click();
    await page.getByLabel('Nombre').fill(`Barrido ${width}`);
    await page.getByRole('button', { name: 'Crear y abrir el código' }).click();
    await expect(page.getByRole('heading', { name: `Barrido ${width}` })).toBeVisible();

    // Sin versión guardada no hay barrido: lo dice junto a la elección.
    await page.getByRole('button', { name: 'Probar', exact: true }).click();
    let dialog = page.getByRole('dialog');
    await dialog.getByRole('group', { name: 'Qué tipo de prueba' }).getByRole('button', { name: 'Barrido' }).click();
    await expect(dialog.getByText(/Un barrido necesita una versión guardada/)).toBeVisible();
    // Una prueba normal guarda el código como v1.
    await dialog.getByRole('group', { name: 'Qué tipo de prueba' }).getByRole('button', { name: 'Una prueba' }).click();
    await dialog.getByRole('button', { name: 'Probar', exact: true }).click();
    await expect(page.getByRole('heading', { name: /^Prueba \d+ · v1/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Operaciones', exact: true })).toBeVisible({ timeout: 120_000 });

    // Un barrido de mediaRapida sobre la v1: lo reservado se dice con fechas y se cuentan las combinaciones.
    await newTest(page);
    dialog = page.getByRole('dialog');
    await dialog.getByRole('group', { name: 'Qué tipo de prueba' }).getByRole('button', { name: 'Barrido' }).click();
    await expect(dialog.getByText(/queda reservado/)).toBeVisible({ timeout: 20_000 });
    await dialog.getByText('Variar mediaRapida').click();
    await dialog.getByLabel('mediaRapida: desde').fill('4');
    await dialog.getByLabel('mediaRapida: hasta').fill('8');
    await dialog.getByLabel('mediaRapida: paso').fill('2');
    await expect(dialog.getByText(/3 combinaciones/)).toBeVisible();
    await expectFits(page, size);
    await shot(page, `barrido-form-${width}`);
    await dialog.getByRole('button', { name: 'Lanzar el barrido' }).click();

    const ranked = page.getByRole('list', { name: 'Combinaciones, de mejor a peor' });
    await expect(ranked.getByText(/^#3$/)).toBeVisible({ timeout: 120_000 });
    await expect(page.getByText(/Sin usar:/)).toBeVisible();
    await expectFits(page, size);
    await shot(page, `barrido-resultados-${width}`);

    // La mejor se congela como versión nueva, y el botón pasa a enlazarla.
    await ranked.getByRole('button', { name: /^Crear versión con / }).first().click();
    await expect(ranked.getByRole('link', { name: /^Ver la v2/ })).toBeVisible({ timeout: 20_000 });

    // Una prueba de una versión v2: sus parámetros salen de lo que declara el código.
    await newTest(page);
    dialog = page.getByRole('dialog');
    await dialog.getByText('Cambiar parámetros solo en esta prueba').click();
    await expect(dialog.getByText('Entero de 2 a 100 · inicial 9')).toBeVisible({ timeout: 20_000 });
    await expectFits(page, size);
    await shot(page, `prueba-parametros-${width}`);
    await dialog.getByRole('button', { name: 'Cancelar' }).click();

    // Walk-forward: solo se enseñan las pruebas de cada ventana.
    await newTest(page);
    dialog = page.getByRole('dialog');
    await dialog.getByRole('group', { name: 'Qué tipo de prueba' }).getByRole('button', { name: 'Walk-forward' }).click();
    await dialog.getByText('Variar mediaRapida').click();
    await dialog.getByLabel('mediaRapida: desde').fill('5');
    await dialog.getByLabel('mediaRapida: hasta').fill('7');
    await dialog.getByLabel('mediaRapida: paso').fill('2');
    await dialog.getByLabel(/^Ventanas/).fill('2');
    await expectFits(page, size);
    await dialog.getByRole('button', { name: 'Lanzar el walk-forward' }).click();
    await expect(page.getByText(/^Suma de las pruebas/)).toBeVisible({ timeout: 120_000 });
    await expect(page.getByText(/\(2 de 2\)/)).toBeVisible({ timeout: 120_000 });
    await expectFits(page, size);
    await shot(page, `walk-forward-${width}`);

    // Lo que se pulsa con el dedo mide 44 px o más.
    const small = await page.evaluate(() => [...document.querySelectorAll('main button, main a.btn, main input, main select')]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44 && el.type !== 'checkbox' && el.type !== 'radio'; })
      .map((el) => `${el.tagName} ${el.getAttribute('aria-label') || el.textContent.trim().slice(0, 30)} ${Math.round(el.getBoundingClientRect().height)}`));
    expect(small).toEqual([]);
    expect(errors).toEqual([]);
  });
}
