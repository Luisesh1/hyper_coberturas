const { test, expect } = require('@playwright/test');
const { SIZES, createState, expectFits, mockApi, shot } = require('./helpers/lab-mock');
const { finish } = require('./helpers/lab-experiments');

// El Laboratorio: crear, probar, comparar, decidir y cargar una versión en una cuenta.
// Vistas y diálogos a 1280, 390 y 320 px, en los dos temas.

const LEGACY = [{
  id: 1, strategyId: 11, strategyName: 'Squeeze con EMA 55', asset: 'BTC', timeframe: '15m', timestamp: 1765000000000, config: {},
  result: { config: { asset: 'BTC', timeframe: '15m' }, metrics: { netPnl: 12.4, trades: 2, winRate: 50, maxDrawdown: 3 }, trades: [], signals: [] },
}];

for (const size of SIZES) {
  for (const theme of ['dark', 'light']) {
    test.describe(`${size.name} px, tema ${theme}`, () => {
      const id = `${size.name}-${theme}`;
      const isPhone = size.touch;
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
      const openExperiment = async (number) => {
        await page.getByRole('button', { name: new RegExp(`Prueba ${number}\\b`) }).click();
        await expect(page.getByRole('heading', { name: new RegExp(`^Prueba ${number} `) })).toBeVisible();
      };

      test('estrategias: la lista enseña qué opera, la última prueba y los backtests de antes', async () => {
        await page.addInitScript((runs) => localStorage.setItem('hl_backtesting_runs_v2:11', JSON.stringify(runs)), LEGACY);
        await page.goto('/laboratorio');
        await expect(page.getByRole('link', { name: /Squeeze con EMA 55/ }).first()).toBeVisible();
        await expect(page.getByText('Real', { exact: true }).first()).toBeVisible();
        await check('estrategias');
        await page.getByText(/Backtests anteriores, guardados en este navegador/).click();
        await expect(page.getByText(/no guardaron el código/)).toBeVisible();
        await check('backtests-de-antes');
        await page.getByRole('button', { name: '+ Nueva estrategia' }).click();
        await page.getByLabel('Nombre').fill('Rebote en soporte');
        await check('nueva-estrategia');
        await page.getByRole('button', { name: 'Crear y abrir el código' }).click();
        await expect(page).toHaveURL(/\/laboratorio\/21\/codigo$/);
        await expect(page.getByRole('heading', { name: 'Rebote en soporte' })).toBeVisible();
      });

      test('código: ensayo sin guardar, aviso al salir y versión con reintento', async () => {
        await page.goto('/laboratorio');
        await page.getByRole('link', { name: /Squeeze con EMA 55/ }).first().click();
        await expect(page.getByRole('heading', { name: 'Squeeze con EMA 55' })).toBeVisible();
        await check('codigo');
        if (isPhone) {
          await page.getByRole('button', { name: 'Editar a pantalla completa' }).click();
          await expect(page.getByRole('dialog').locator('.cm-content')).toBeVisible();
          await check('codigo-editor');
        }
        await (isPhone ? page.getByRole('dialog') : page).locator('.cm-content').first().click();
        await page.keyboard.press('Control+End');
        await page.keyboard.type('\n// mío');
        if (isPhone) await page.getByRole('button', { name: 'Listo' }).click();
        await expect(page.getByText(/con cambios sin guardar/)).toBeVisible();

        await page.getByRole('button', { name: 'Ensayar' }).click();
        await expect(page.getByTestId('backtest-chart')).toBeVisible();
        await expect(page.getByText(/No se ha podido dibujar rsi: faltan velas/)).toBeVisible();
        await check('ensayo');

        await page.goBack();
        await expect(page.getByRole('dialog', { name: 'Hay cambios sin guardar' })).toBeVisible();
        await check('salir-sin-guardar');
        await page.getByRole('button', { name: 'Seguir aquí' }).click();
        await expect(page.getByText(/con cambios sin guardar/)).toBeVisible();

        await page.getByRole('button', { name: 'Guardar versión' }).click();
        const dialog = page.getByRole('dialog');
        await dialog.getByLabel(/Qué cambia/).fill('Más margen en el stop');
        await dialog.getByRole('button', { name: 'Guardar versión' }).click();
        await expect(dialog.getByRole('alert')).toContainText('no está disponible');
        await expect(dialog.getByLabel(/Qué cambia/)).toHaveValue('Más margen en el stop');
        await check('guardar-version-fallo');
        await dialog.getByRole('button', { name: 'Reintentar' }).click();
        await expect(dialog).toBeHidden();
        await expect(page.getByText('Igual que la v4')).toBeVisible();
      });

      test('lo escrito sin guardar vuelve tras caducar la sesión, y se pregunta antes de cerrarla', async () => {
        await page.goto('/laboratorio/11/codigo');
        const write = async (text) => {
          if (isPhone) await page.getByRole('button', { name: 'Editar a pantalla completa' }).click();
          await (isPhone ? page.getByRole('dialog') : page).locator('.cm-content').first().click();
          await page.keyboard.press('Control+End');
          await page.keyboard.type(text);
          if (isPhone) await page.getByRole('button', { name: 'Listo' }).click();
        };
        await write('\n// lo mío');
        await expect(page.getByText(/con cambios sin guardar/)).toBeVisible();
        await page.getByTitle('Cerrar sesión').click();
        await expect(page.getByRole('dialog', { name: 'Hay cambios sin guardar' })).toBeVisible();
        await check('cerrar-sesion');
        await page.getByRole('button', { name: 'Cancelar' }).click();
        // La sesión caduca: cualquier petición responde 401 y aparece la entrada.
        await page.route(/\/api\/strategies\/validate-draft$/, (route) => route.fulfill({ status: 401, contentType: 'application/json', body: '{"success":false,"error":"Sesión caducada"}' }));
        await page.getByRole('button', { name: 'Revisar código' }).click();
        await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
        await page.goto('/laboratorio/11/codigo'); // vuelve a entrar el mismo usuario
        await expect(page.getByRole('button', { name: 'Recuperar' })).toBeVisible();
        await check('recuperar');
        await page.getByRole('button', { name: 'Recuperar' }).click();
        await expect(page.getByText(/con cambios sin guardar/)).toBeVisible();
        state.strategies[0].updatedAt += 5; // otra pestaña guarda
        await page.getByRole('button', { name: 'Guardar borrador' }).click();
        await expect(page.getByRole('alert')).toContainText('desde otro sitio');
        await check('borrador-cambiado');
        await page.getByRole('button', { name: 'Guardar lo mío' }).click();
        await expect(page.getByText(/con cambios sin guardar/)).toHaveCount(0);
        expect(state.strategies[0].scriptSource).toContain('// lo mío');
        await page.reload();
        await expect(page.getByRole('heading', { name: 'Squeeze con EMA 55' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Recuperar' })).toHaveCount(0);
      });

      test('ensayos: siguen en este navegador y se comparan dos', async () => {
        await page.goto('/laboratorio/11/codigo');
        for (let i = 1; i <= 2; i += 1) {
          await page.getByRole('button', { name: 'Ensayar' }).click();
          await expect(page.getByText(`Ensayos de este navegador (${i})`)).toBeVisible();
        }
        await page.reload();
        await page.getByText('Ensayos de este navegador (2)').click();
        const boxes = page.getByRole('checkbox', { name: /^Comparar el ensayo/ });
        await boxes.nth(0).check();
        await boxes.nth(1).check();
        await expect(page.getByRole('region', { name: 'Comparar ensayos' })).toBeVisible();
        await check('ensayos-guardados');
      });

      test('versiones: árbol, diferencias y una comparación enorme', async () => {
        await page.goto('/laboratorio/11/versiones?version=103');
        await expect(page.getByRole('heading', { name: 'Versión 3' })).toBeVisible();
        await expect(page.getByText('2 líneas nuevas, 1 quitada')).toBeVisible();
        await check('versiones');
        await page.getByLabel('Comparar con').selectOption({ label: 'v1' });
        await expect(page.getByText('20,500 líneas nuevas, 20,500 quitadas')).toBeVisible();
        expect(await page.locator('[data-line]').count()).toBeLessThanOrEqual(400);
        await expectFits(page, size);
        await page.reload();
        await expect(page.getByRole('heading', { name: 'Versión 3' })).toBeVisible();
      });

      test('cola: con la máquina ocupada dice el motivo del servidor', async () => {
        state.waiting = { code: 'MACHINE_BUSY', reason: 'Falta memoria: 300 MB libres y hay que dejar 512 MB al resto', until: null };
        await page.goto('/laboratorio/11/experimentos');
        const queue = page.getByRole('region', { name: 'Cola' });
        await expect(queue).toContainText('El servidor está muy cargado y las pruebas esperan (Falta memoria: 300 MB libres y hay que dejar 512 MB al resto). Seguirán solas.');
        await check('cola-maquina-ocupada');
      });

      test('pruebas: resultado, periodo real, precio y fallo', async () => {
        state.isBusyOnce = true; // abrir un resultado con el servidor ocupado: espera y lo abre solo
        await page.goto('/laboratorio/11/experimentos');
        await expect(page.getByRole('region', { name: 'Cola' })).toContainText('En marcha');
        if (isPhone) await check('pruebas-lista');
        await openExperiment(34);
        await expect(page.getByText('+$943.20').first()).toBeVisible();
        await expect(page.getByText('Ganó', { exact: false }).first()).toBeVisible({ timeout: 10_000 });
        await check('prueba');
        await page.getByRole('button', { name: 'Ver en el precio' }).click();
        await expect(page.getByTestId('backtest-chart')).toBeVisible();
        await check('prueba-precio');
        await page.reload();
        await expect(page.getByRole('heading', { name: /^Prueba 34 / })).toBeVisible();

        if (isPhone) await page.getByRole('button', { name: /Todas las pruebas/ }).click();
        await openExperiment(33);
        await expect(page.getByText(/no cubre todo el periodo/)).toBeVisible();
        await expect(page.getByText(/Faltan 12 velas/)).toBeVisible();
        await expect(page.getByText('Resultado reutilizado.')).toBeVisible();
        await expect(page.getByRole('button', { name: 'Calcular de nuevo' })).toBeVisible();
        await check('prueba-parcial');
        if (isPhone) await page.goBack();
        await openExperiment(31);
        await expect(page.getByRole('alert')).toContainText('fast is not defined');
        await check('prueba-fallida');
      });

      test('comparar: dice qué cambia y cuándo no se puede comparar', async () => {
        await page.goto('/laboratorio/11/experimentos');
        await page.getByRole('checkbox', { name: 'Comparar la prueba 34' }).check();
        await page.getByRole('checkbox', { name: 'Comparar la prueba 32' }).check();
        await page.getByRole('button', { name: 'Comparar', exact: true }).click();
        await expect(page.getByText('Cambia la versión, stop loss.')).toBeVisible();
        await expect(page.getByText('Mejor', { exact: true }).first()).toBeVisible();
        await check('comparar');
        state.differences = { ...state.differences, period: true, data: true };
        await page.reload();
        await expect(page.getByText(/No cubren el mismo periodo\. No usan los mismos precios\./)).toBeVisible();
        await expect(page.getByText('Mejor', { exact: true })).toHaveCount(0);
        await check('comparar-distinto-periodo');
      });

      test('probar, seguir la cola por WebSocket y decidir', async () => {
        await page.goto('/laboratorio/11/experimentos');
        await page.getByRole('button', { name: '+ Nueva prueba' }).click();
        await page.getByLabel(/Qué quieres comprobar/).fill('Aguanta el último mes');
        await check('nueva-prueba');
        await page.getByRole('dialog').getByRole('button', { name: 'Probar', exact: true }).click();
        await expect(page.getByRole('heading', { name: /^Prueba 36 / })).toBeVisible();
        await expect(page.getByText(/Está en la cola/)).toBeVisible();
        await check('prueba-en-cola');
        finish(state, 36, { netPnl: 77 });
        await expect(page.getByText('+$77.00').first()).toBeVisible();

        await page.getByRole('button', { name: 'Anotar decisión' }).click();
        await page.getByText('Seguir con esta versión').click();
        await page.getByLabel('¿Por qué?').fill('Cae la mitad que la anterior');
        await check('decision');
        await page.getByRole('button', { name: 'Guardar decisión' }).click();
        await expect(page.getByRole('dialog')).toBeHidden();
        await expect(page.getByText(/Cae la mitad que la anterior/).first()).toBeVisible();
      });

      test('despliegue: carga la versión, enseña los bots y explica por qué no se archiva', async () => {
        state.saveVersionFailures = 0;
        await page.goto('/laboratorio/11/despliegue');
        await expect(page.getByRole('link', { name: 'Abrir el bot #13' })).toBeVisible();
        await check('despliegue');
        await page.getByRole('button', { name: 'Más acciones' }).click();
        await expect(page.getByRole('button', { name: 'Archivar estrategia' })).toBeDisabled();
        await check('archivar-bloqueado');
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'Cambiar el bot #12 a la v3' }).click();
        await expect(page.getByRole('dialog')).toContainText('de la v2 a la v3');
        await check('cambiar-bot');
        await page.getByRole('dialog').getByRole('button', { name: 'Cambiar', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Cambiar el bot #12 a la v3' })).toHaveCount(0);
        await page.getByRole('combobox', { name: /^Versión/ }).selectOption('102');
        await page.getByRole('button', { name: 'Cargar la v2 en una cuenta' }).click();
        await expect(page).toHaveURL(/\/laboratorio\/bots\?bot=nuevo&estrategia=11&version=102$/);
        await expect(page.getByLabel(/^Estrategia/)).toHaveValue('11');
        await expect(page.getByText(/Usará la v2/)).toBeVisible();
        await check('bot-desde-version');
      });

      test('una versión guardada por una aplicación: cambiar un bot o crear uno pide que lo confirmes tú', async () => {
        state.versions.find(({ id }) => id === 103).createdByApp = 'Claude';
        await page.goto('/laboratorio/11/despliegue?version=103');
        await expect(page.getByText('Guardada por la aplicación «Claude»')).toBeVisible();
        await page.getByRole('button', { name: 'Cambiar el bot #12 a la v3' }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toContainText('la guardó la aplicación «Claude», no tú');
        await expect(dialog).toContainText('de la v2 a la v3');
        await check('cambiar-bot-app');
        await dialog.getByRole('button', { name: 'Cancelar' }).click();
        await expect(dialog).toBeHidden();

        await page.goto('/laboratorio/bots?bot=nuevo&estrategia=11&version=103');
        await expect(page.getByText(/Guardada por la aplicación «Claude», no por ti/)).toBeVisible();
        await check('bot-version-app');
        await page.getByRole('button', { name: /Cuenta Hyperliquid/ }).click();
        await page.getByRole('listbox').getByRole('option').first().click();
        await page.getByRole('button', { name: 'Crear bot' }).click();
        await expect(page.getByRole('dialog')).toContainText('la guardó la aplicación «Claude», no tú');
        await check('crear-bot-app');
      });

      test('una estrategia que creó una aplicación lo dice, y crear un bot con su borrador pide que lo confirmes tú', async () => {
        state.strategies[0].createdByApp = 'ChatGPT';
        const running = state.experiments.find(({ id: one }) => one === 35);
        Object.assign(running, { status: 'cancelled', cancelledByApp: 'ChatGPT' });
        Object.assign(running.runs[0], { status: 'cancelled' });
        await page.goto('/laboratorio');
        await expect(page.getByRole('link', { name: /Squeeze con EMA 55/ })).toContainText('Creada por la aplicación «ChatGPT»');
        await check('estrategia-app');
        await page.goto('/laboratorio/11/experimentos?prueba=35');
        await expect(page.getByTestId('strategy-origin')).toHaveText('Creada por la aplicación «ChatGPT». Revisa su código antes de llevarla a una cuenta.');
        await expect(page.getByRole('region', { name: 'Prueba 35' })).toContainText('Cancelada por la aplicación «ChatGPT» antes de que terminara');
        await check('cancelada-app');

        await page.goto('/laboratorio/bots?bot=nuevo&estrategia=11');
        await expect(page.getByText(/Creada por la aplicación «ChatGPT», no por ti/)).toBeVisible();
        await page.getByRole('button', { name: /Cuenta Hyperliquid/ }).click();
        await page.getByRole('listbox').getByRole('option').first().click();
        await page.getByRole('button', { name: 'Crear bot' }).click();
        await expect(page.getByRole('dialog')).toContainText('la creó la aplicación «ChatGPT», no tú');
        await check('crear-bot-borrador-app');
      });

      test('indicadores: se edita y se avisa antes de perderlo', async () => {
        await page.goto('/laboratorio/indicadores');
        if (isPhone) await check('indicadores-lista');
        await page.getByRole('button', { name: /Compresión de volatilidad/ }).click();
        await expect(page.getByLabel('Nombre', { exact: true })).toHaveValue('Compresión de volatilidad');
        await check('indicador');
        await page.getByLabel('Nombre', { exact: true }).fill('Otro nombre');
        if (isPhone) await page.goBack();
        else await page.getByRole('link', { name: 'Estrategias', exact: true }).click();
        await expect(page.getByRole('dialog', { name: 'Hay cambios sin guardar' })).toBeVisible();
      });

      test('indicadores y bots: lo que se guardó desde otro sitio no se pisa sin decirlo', async () => {
        const [indicator] = state.indicators;
        indicator.updatedAt = 1_765_900_000_000;
        await page.goto(`/laboratorio/indicadores?indicador=${indicator.id}`);
        await page.getByLabel('Nombre', { exact: true }).fill('El mío');
        await page.waitForTimeout(600); // la copia se escribe al dejar de teclear
        Object.assign(indicator, { name: 'El de la otra', updatedAt: indicator.updatedAt + 5 });
        await page.getByRole('button', { name: 'Guardar', exact: true }).click();
        await expect(page.getByRole('alert')).toContainText('desde otro sitio');
        await check('indicador-cambiado');
        await page.getByRole('button', { name: 'Cargar lo guardado' }).click();
        await expect(page.getByLabel('Nombre', { exact: true })).toHaveValue('El de la otra');
        await expect(page.getByText(/Después se guardaron otros/)).toBeVisible();
        await check('copia-anterior');
        await page.getByRole('button', { name: 'Borrar la copia' }).click();

        const bot = state.bots.find(({ status }) => status !== 'active');
        await page.goto(`/laboratorio/bots?bot=${bot.id}`);
        await page.getByLabel(/Monto en USD/).fill('77');
        bot.leverage = 3;
        await page.getByRole('button', { name: 'Guardar cambios' }).click();
        await expect(page.getByText(/configuración de este bot se guardó desde otro sitio/)).toBeVisible();
        await check('bot-cambiado');
        await page.getByRole('button', { name: 'Guardar lo mío' }).click();
        await expect(page.getByRole('button', { name: 'Guardar lo mío' })).toHaveCount(0);
        expect(bot.sizeUsd).toBe(77);
      });

      test('una clave en los parámetros: no se copia, y el ensayo se guarda sin ellos', async () => {
        state.strategies[0].defaultParams = { fast: 9, apiKey: 'zzz-clave' };
        await page.goto('/laboratorio/11/codigo');
        await page.getByRole('button', { name: 'Ensayar' }).click();
        await page.getByText(/Ensayos de este navegador \(1\)/).click();
        await page.getByRole('listitem').getByText(/operaci/).first().click();
        await expect(page.getByText(/Se guardó sin los parámetros/)).toBeVisible();
        await check('ensayo-sin-parametros');
        expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('zzz-clave');
      });

      test('pestañas y enlaces: caben sin desplazarse a los lados y, en táctil, se pulsan bien', async () => {
        // Cada grupo de pestañas cabe entero; en táctil, cada una y cada enlace miden 44 px.
        const reach = async () => {
          const report = await page.evaluate((touch) => {
            const tooWide = [...document.querySelectorAll('main nav, main [role="group"]')]
              .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.getAttribute('aria-label'));
            const small = touch ? [...document.querySelectorAll('main nav a, main [role="group"] button, main p > a')]
              .filter((el) => el.getBoundingClientRect().height > 0 && el.getBoundingClientRect().height < 43.5).map((el) => el.textContent.trim()) : [];
            return { tooWide, small };
          }, isPhone);
          expect(report).toEqual({ tooWide: [], small: [] });
        };
        await page.goto('/laboratorio/11/versiones?version=103');
        await expect(page.getByRole('heading', { name: 'Versión 3' })).toBeVisible();
        await reach();
        await page.goto('/laboratorio/11/experimentos?prueba=34');
        await expect(page.getByText('Ganó', { exact: false }).first()).toBeVisible({ timeout: 10_000 });
        await reach();
        await page.goto('/laboratorio/999');
        await expect(page.getByRole('link', { name: 'Volver a las estrategias' }).last()).toBeVisible();
        await reach();
        await shot(page, `alcance-${id}`);
      });

      test('un fallo al cargar no dice que no hay nada', async () => {
        await page.route(/\/api\/strategies$/, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"success":false,"error":"x"}' }));
        await page.goto('/laboratorio');
        await expect(page.getByRole('alert').first()).toContainText('No se han podido cargar las estrategias');
        await expect(page.getByText(/Aún no tienes/)).toHaveCount(0);
        await check('fallo-al-cargar');
      });
    });
  }
}

test('las direcciones de antes llevan al mismo sitio y conservan la selección', async ({ page }) => {
  await mockApi(page, createState());
  for (const [from, to] of [
    ['/estrategias', /\/laboratorio$/], ['/backtesting', /\/laboratorio$/], ['/bots', /\/laboratorio\/bots$/],
    ['/bots?bot=12', /\/laboratorio\/bots\?bot=12$/],
  ]) {
    await page.goto(from);
    await expect(page).toHaveURL(to);
  }
  await expect(page.getByRole('heading', { name: /#12/ })).toBeVisible();
});

test('se puede ir de la lista al código y a las pruebas solo con el teclado', async ({ page }) => {
  await mockApi(page, createState());
  await page.goto('/laboratorio');
  const card = page.getByRole('link', { name: /Squeeze con EMA 55/ }).first();
  await card.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Squeeze con EMA 55' })).toBeVisible();
  await page.getByRole('link', { name: /^Pruebas/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/experimentos/);
});
