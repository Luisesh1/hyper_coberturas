const { test, expect } = require('@playwright/test');
const { SIZES, createState, expectFits, mockApi, shot } = require('./helpers/lab-mock');

// Empezar una estrategia con una plantilla v2: el formulario de parámetros sale de lo
// que declara el código, y la guía está en el editor. A 1280, 390 y 320 px, en los dos temas.

for (const size of SIZES) {
  for (const theme of ['dark', 'light']) {
    test.describe(`${size.name} px, tema ${theme}`, () => {
      const id = `${size.name}-${theme}`;
      let page;
      let state;
      let errors;
      test.beforeEach(async ({ browser }) => {
        const context = await browser.newContext({ viewport: size.viewport, hasTouch: size.touch });
        page = await context.newPage();
        errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        state = createState();
        await mockApi(page, state, theme);
      });
      test.afterEach(async () => {
        expect(errors).toEqual([]);
        await page.context().close();
      });
      const check = async (name) => { await expectFits(page, size); await shot(page, `${name}-${id}`); };

      test('plantilla: se elige, se ven sus parámetros y la guía', async () => {
        await page.goto('/laboratorio');
        await page.getByRole('button', { name: '+ Nueva estrategia' }).click();
        const dialog = page.getByRole('dialog', { name: 'Nueva estrategia' });
        await dialog.getByRole('radio', { name: /Ruptura con salida parcial/ }).check();
        await dialog.getByLabel('Nombre').fill('Ruptura de prueba');
        await check('plantillas');
        await dialog.getByRole('button', { name: 'Crear y abrir el código' }).click();
        await expect(page).toHaveURL(/\/laboratorio\/21\/codigo$/);
        expect(state.strategies[0].scriptSource).toContain('module.exports.onBar');

        // El formulario, generado desde `params`.
        const canal = page.locator('label').filter({ has: page.locator('b', { hasText: /^canal$/ }) });
        await expect(canal.getByText('Entero de 5 a 200 · inicial 24')).toBeVisible();
        await expect(page.locator('label').filter({ has: page.locator('b', { hasText: /^breakEven$/ }) }).getByRole('checkbox')).toBeChecked();
        await canal.getByRole('textbox').fill('500');
        await expect(page.getByText('Debe ser 200 como máximo')).toBeVisible();
        await canal.getByRole('textbox').fill('30');
        await expect(page.getByText('Debe ser 200 como máximo')).toBeHidden();
        await expect(page.getByText(/Cambios sin guardar/)).toBeVisible();
        await check('plantilla-parametros');

        await page.getByText('Guía para escribir estrategias').click();
        await expect(page.getByRole('heading', { name: 'Igual en la prueba y en real' })).toBeVisible();
        await check('guia');
      });
    });
  }
}
