const { test, expect } = require('@playwright/test');
const { HEDGE_REASON, MIXED, SIZES, UNPROTECTED, createState, expectFits, mockApi, shot } = require('./helpers/lab-mock');

// Uso de cada cuenta, versión de cada bot y avisos de cuenta mixta.

for (const size of SIZES) {
  for (const theme of size.name === '320' ? ['dark'] : ['dark', 'light']) {
    test.describe(`${size.name} px, tema ${theme}`, () => {
      const id = `${size.name}-${theme}`;
      let page;
      let state;
      test.beforeEach(async ({ browser }) => {
        const context = await browser.newContext({ viewport: size.viewport, hasTouch: size.touch });
        page = await context.newPage();
        state = createState();
        await mockApi(page, state, theme);
      });
      test.afterEach(() => page.context().close());

      test('cuentas: se ve su uso, se cambia y el rechazo se explica', async () => {
        const changeUse = page.getByRole('article').filter({ hasText: 'Liquidez principal' }).getByRole('button', { name: 'Cambiar uso' });
        await page.goto('/config?section=accounts');
        for (const label of ['Para coberturas', 'Para bots', 'Sin asignar']) await expect(page.getByText(label, { exact: true }).first()).toBeVisible();
        await expectFits(page, size);
        await shot(page, `cuentas-${id}`);

        await changeUse.click();
        const dialog = page.getByRole('dialog');
        await dialog.getByText('Para bots', { exact: true }).click();
        await dialog.getByRole('button', { name: 'Guardar uso' }).click();
        await expect(dialog.getByRole('alert')).toContainText('ciérralas antes de cambiar su uso');
        await expectFits(page, size);
        await shot(page, `cuenta-uso-rechazado-${id}`);
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await expect(changeUse).toBeFocused();
      });

      test('bots: la cuenta mixta avisa en la lista y en la ficha', async () => {
        await page.goto('/laboratorio/bots');
        const item = page.getByRole('button', { name: /#14 · SOL/ });
        await expect(item).toContainText('Cuenta compartida con coberturas');
        await expectFits(page, size);
        await shot(page, `bots-lista-${id}`);
        await item.click();
        await expect(page.getByText(MIXED)).toBeVisible();
        await expect(page.getByText('mixed_account')).toHaveCount(0);
        if (size.touch) {
          // La ficha se abre por arriba, sin que la cabecera fija tape su título.
          const back = page.getByRole('button', { name: 'Volver a la lista de bots' });
          expect(await back.evaluate((el) => { const r = el.getBoundingClientRect(); return document.elementFromPoint(r.left + 5, r.top + 5) === el; })).toBe(true);
        }
        await expectFits(page, size);
        await shot(page, `bot-cuenta-mixta-${id}`);
        if (size.touch) {
          await page.goBack();
          await expect(item).toBeVisible();
        }
      });

      test('bots: «Actualizar bot» dice por qué no se puede, y actualiza tras confirmar', async () => {
        await page.goto('/laboratorio/bots?bot=13');
        await expect(page.getByText('Hay cambios sin aplicar').last()).toBeVisible();
        await expect(page.getByRole('button', { name: 'Actualizar bot' })).toBeDisabled();
        await expect(page.getByText('Pausa el bot y cierra su posición para poder actualizarlo.')).toBeVisible();
        await expectFits(page, size);
        await shot(page, `bot-activo-${id}`);

        await page.goto('/laboratorio/bots?bot=12');
        await page.getByRole('button', { name: 'Actualizar bot' }).click();
        await expectFits(page, size);
        await shot(page, `bot-actualizar-${id}`);
        await page.getByRole('dialog').getByRole('button', { name: 'Actualizar' }).click();
        await expect(page.getByRole('heading', { name: /#12 · .* v3/ })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Actualizar bot' })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Archivar' })).toBeEnabled();
        await expect(page.getByRole('button', { name: 'Eliminar' })).toHaveCount(0);
      });

      test('bots: reanudar confirma lo guardado y nunca arranca con cambios a medias', async () => {
        await page.goto('/laboratorio/bots?bot=12');
        await page.getByRole('textbox', { name: /^Monto en USD/ }).fill('50');
        await expect(page.getByRole('button', { name: 'Reanudar' })).toBeDisabled();
        await expect(page.getByText('Guarda o descarta los cambios antes de activarlo.')).toBeVisible();
        await expectFits(page, size);
        await shot(page, `bot-sin-guardar-${id}`);
        await page.getByRole('button', { name: 'Descartar cambios' }).click();
        await page.getByRole('button', { name: 'Reanudar' }).click();
        const dialog = page.getByRole('dialog', { name: 'Reanudar bot #12' });
        for (const part of ['BTC', '$100.00', '5x', '«Robots»', 'v2', 'dinero real']) await expect(dialog).toContainText(part);
        await expectFits(page, size);
        await expect(dialog.getByRole('button', { name: 'Operar con dinero real' })).toBeDisabled();
        await dialog.getByLabel('Tu contraseña').fill('prueba-local');
        await shot(page, `bot-reanudar-${id}`);
        await dialog.getByRole('button', { name: 'Operar con dinero real' }).click();
        await expect(page.getByRole('alert')).toContainText('que no abrió este bot');
      });

      test('bots: parado y con posición, decide el servidor; el SL/TP y la activación apagada se explican', async () => {
        const message = 'Activar bots con dinero real está desactivado por ahora en este servidor.';
        Object.assign(state.bots.find((b) => b.id === 16), {
          activationBlock: { code: 'BOT_LIVE_ACTIVATION_DISABLED', message }, hasPendingChanges: true, managedPosition: { side: 'long', size: 0.5 },
        });
        await page.goto('/laboratorio/bots?bot=16');
        await expect(page.getByRole('button', { name: 'Reanudar' })).toBeDisabled();
        await expect(page.getByText(message)).toBeVisible();
        await expect(page.getByText(/no se pueden cambiar el stop loss ni el take profit/)).toBeVisible();
        for (const name of ['Archivar', 'Actualizar bot']) await expect(page.getByRole('button', { name })).toBeEnabled();
        await expectFits(page, size);
        await shot(page, `bot-activacion-apagada-${id}`);
      });

      test('bots: un problema se lee en la lista y arriba en la ficha; pausar con posición avisa', async () => {
        await page.goto('/laboratorio/bots');
        await expect(page.getByRole('button', { name: /#15 · BTC/ })).toContainText('abierta sin SL/TP');
        await expect(page.getByRole('button', { name: /#16 · ETH/ })).toContainText('Cambios sin comprobar');
        await expect(page.getByText('Precios en Vivo')).toHaveCount(0);
        await page.getByRole('button', { name: /#15 · BTC/ }).click();
        await expect(page.getByRole('alert')).toContainText(UNPROTECTED);
        if (size.touch) {
          const top = (name) => page.getByRole('heading', { name, exact: true }).evaluate((el) => el.getBoundingClientRect().top);
          expect(await top('Estado')).toBeLessThan(await top('Configuración'));
        }
        await expectFits(page, size);
        await shot(page, `bot-problema-${id}`);
        await page.getByRole('button', { name: 'Pausar' }).click();
        await expect(page.getByRole('dialog', { name: 'Pausar bot #15' })).toContainText('sigue abierta');
        await expectFits(page, size);
        await shot(page, `bot-pausar-${id}`);
      });

      test('bots: el selector no ofrece cuentas de coberturas y lo explica', async () => {
        await page.goto('/laboratorio/bots?bot=nuevo');
        await expect(page.getByText(HEDGE_REASON)).toBeVisible();
        await page.getByRole('button', { name: /Cuenta Hyperliquid/ }).click();
        const options = page.getByRole('listbox').getByRole('option');
        await expect(options).toHaveCount(2);
        await expect(options.filter({ hasText: 'Liquidez principal' })).toHaveCount(0);
        await expectFits(page, size);
        await shot(page, `bot-nuevo-${id}`);
      });
    });
  }
}
