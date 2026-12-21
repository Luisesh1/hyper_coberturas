const path = require('path');
const { test, expect } = require('@playwright/test');

// Ajustes › Acceso de agentes. /api mockeada con estado. Capturas: E2E_SHOTS=<carpeta>.

const SHOTS = process.env.E2E_SHOTS;
const MCP_URL = 'https://hypercover.example.com/mcp';
const HOUR = 3_600_000;
const NOW = Date.now();
const HOSTILE = '‮gnoroW‬ «Banco» <img src=x onerror=alert(1)> con un nombre largo que no cabe en el móvil';

function createState({ enabled = true } = {}) {
  return {
    status: enabled ? { enabled: true, url: MCP_URL } : { enabled: false, url: null },
    grants: [
      { id: 31, clientName: 'ChatGPT', scopes: ['read', 'research'], redirectHost: 'chatgpt.com', createdAt: NOW - 50 * HOUR, lastUsedAt: NOW - 2 * HOUR },
      { id: 30, clientName: 'Claude', scopes: ['read'], redirectHost: 'claude.ai', createdAt: NOW - 30 * HOUR, lastUsedAt: null },
      { id: 29, clientName: 'ChatGPT', scopes: ['read'], redirectHost: 'chatgpt.com', createdAt: NOW - 200 * HOUR, lastUsedAt: NOW - 120 * HOUR },
      { id: 27, clientName: 'ChatGPT', scopes: ['read', 'research'], redirectHost: 'chatgpt.example.net', createdAt: NOW - 5 * HOUR, lastUsedAt: null },
      // Claude Code abre un puerto distinto en cada conexión: es el mismo sitio.
      { id: 26, clientName: 'Claude Code', scopes: ['read', 'research'], redirectHost: '127.0.0.1:50001', createdAt: NOW - 20 * HOUR, lastUsedAt: NOW - 4 * HOUR },
      { id: 25, clientName: 'Claude Code', scopes: ['read'], redirectHost: '[::1]:50002', createdAt: NOW - 90 * HOUR, lastUsedAt: null },
      { id: 28, clientName: HOSTILE, scopes: ['read'], redirectHost: 'localhost:43117', createdAt: NOW - 3 * HOUR, lastUsedAt: NOW - HOUR },
    ],
    revoked: [],
  };
}

async function mockApi(page, state, theme) {
  await page.addInitScript((t) => {
    localStorage.setItem('hl_token', 'test-token');
    localStorage.setItem('hl_user', JSON.stringify({ id: 1, userId: 1, username: 'admin', name: 'Administrador', role: 'superuser' }));
    localStorage.setItem('hlbot_theme', t);
    document.addEventListener('DOMContentLoaded', () => {
      document.head.insertAdjacentHTML('beforeend', '<style>[title="Abrir DevLogPanel"]{display:none!important}</style>');
    });
  }, theme);
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const request = route.request();
    const at = new URL(request.url()).pathname.replace('/api', '');
    const send = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ success: true, data }) });
    let m;
    if (at === '/agent-access/status') return send(state.status);
    if (at === '/agent-access/grants') return send(state.grants);
    if ((m = at.match(/^\/agent-access\/grants\/(\d+)$/)) && request.method() === 'DELETE') {
      state.revoked.push(Number(m[1]));
      state.grants = state.grants.filter((g) => g.id !== Number(m[1]));
      return send(null);
    }
    if (at === '/settings') return send({});
    return send([]);
  });
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

/** Nada se sale por los lados y, en táctil, lo que se pulsa mide 44 px. */
async function expectFits(page, { touch }) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  const report = await page.evaluate((isTouch) => {
    const width = document.documentElement.clientWidth;
    const root = document.querySelector('[role="dialog"]') || document.querySelector('section[aria-labelledby="agent-access-title"]');
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
    const name = (el) => (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 40);
    const els = [...root.querySelectorAll('*')].filter(visible);
    return {
      overflow: document.documentElement.scrollWidth - width,
      outside: els.filter((el) => el.getBoundingClientRect().right > width + 1).map(name).slice(0, 5),
      small: isTouch ? els.filter((el) => el.matches('button, input, summary') && el.getBoundingClientRect().height < 43.5).map(name).slice(0, 10) : [],
    };
  }, touch);
  expect(report).toEqual({ overflow: 0, outside: [], small: [] });
}

const SIZES = [
  { name: '1280', viewport: { width: 1280, height: 900 }, touch: false },
  { name: '390', viewport: { width: 390, height: 844 }, touch: true },
];

for (const size of SIZES) {
  for (const theme of ['dark', 'light']) {
    test.describe(`${size.name} px, tema ${theme}`, () => {
      const id = `${size.name}-${theme}`;
      let page;
      let state;
      const open = async (options) => {
        state = createState(options);
        await mockApi(page, state, theme);
        await page.goto('/config?section=agents');
        await expect(page.getByRole('heading', { name: 'Acceso de agentes' })).toBeVisible();
      };
      test.beforeEach(async ({ browser }) => {
        const context = await browser.newContext({ viewport: size.viewport, hasTouch: size.touch, permissions: ['clipboard-read', 'clipboard-write'] });
        page = await context.newPage();
        page.on('pageerror', (error) => { throw error; });
      });
      test.afterEach(() => page.context().close());

      test('dirección, instrucciones y aplicaciones conectadas', async () => {
        await open();
        await expect(page.getByLabel('Dirección para conectar')).toHaveValue(MCP_URL);
        await page.getByRole('button', { name: 'Copiar dirección' }).click();
        await expect(page.getByText('Dirección copiada')).toBeVisible();
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(MCP_URL);

        const chatgpt = page.getByRole('group', { name: 'ChatGPT chatgpt.com', exact: true });
        await expect(chatgpt.getByText('2 conexiones')).toBeVisible();
        await expect(chatgpt.getByRole('listitem')).toHaveCount(2);
        // Otra que se llama igual pero responde a otro sitio: aparte y avisada.
        await expect(page.getByRole('group', { name: 'ChatGPT chatgpt.example.net', exact: true })).toContainText('Hay otra aplicación llamada «ChatGPT» que responde a chatgpt.com.');
        await expect(page.getByRole('group', { name: 'Claude claude.ai', exact: true }).getByText('Sin usar todavía')).toBeVisible();
        const local = page.getByRole('group', { name: 'Claude Code En este equipo', exact: true });
        await expect(local.getByText('2 conexiones')).toBeVisible();
        await expect(local).not.toContainText('Hay otra aplicación');
        await expect(local).not.toContainText('5000');
        // El nombre de la aplicación es texto: nada de lo que trae se interpreta.
        await expect(page.locator('main img')).toHaveCount(0);
        await expect(page.getByText('Si cambias la contraseña, se desconectan todas las aplicaciones.')).toBeVisible();
        await expectFits(page, size);
        await shot(page, `${id}-conectadas`);

        // Con teclado: se abren las instrucciones de Claude Code y se copia la orden.
        await page.locator('summary', { hasText: 'Claude Code' }).focus();
        await page.keyboard.press('Enter');
        await expect(page.getByText(`claude mcp add --transport http hypercover ${MCP_URL}`)).toBeVisible();
        await page.getByRole('button', { name: 'Copiar orden' }).focus();
        await page.keyboard.press('Enter');
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`claude mcp add --transport http hypercover ${MCP_URL}`);
        for (const app of ['ChatGPT', 'Claude']) await page.locator('summary', { hasText: new RegExp(`^${app}$`) }).click();
        await expectFits(page, size);
        await shot(page, `${id}-instrucciones`);
      });

      test('desconectar pide confirmación, también con teclado', async () => {
        await open();
        await page.getByRole('button', { name: 'Desconectar Claude', exact: true }).focus();
        await page.keyboard.press('Enter');
        const dialog = page.getByRole('dialog');
        await expect(dialog).toContainText('dejará de poder entrar');
        await expectFits(page, size);
        await shot(page, `${id}-confirmar`);
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
        expect(state.revoked).toEqual([]);

        await page.getByRole('button', { name: 'Desconectar Claude', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name: 'Desconectar' }).click();
        await expect(page.getByRole('group', { name: 'Claude claude.ai', exact: true })).toHaveCount(0);
        expect(state.revoked).toEqual([30]);
      });

      test('con los agentes apagados en el servidor, lo dice y no da dirección', async () => {
        await open({ enabled: false });
        await expect(page.getByText(/no está activado en este servidor/)).toBeVisible();
        await expect(page.getByLabel('Dirección para conectar')).toHaveCount(0);
        await expectFits(page, size);
        await shot(page, `${id}-apagado`);
      });
    });
  }
}

// Pantalla de permiso en el móvil: el aviso contra el phishing siempre a la vista, y los botones caben.
for (const width of [390, 320]) {
  test(`pantalla de permiso a ${width} px: avisa y cabe`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: true });
    const page = await context.newPage();
    page.on('pageerror', (error) => { throw error; });
    await mockApi(page, createState(), 'dark');
    await page.route('**/api/agent-access/consent', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ success: true, data: {
        client: { name: 'ChatGPT' }, redirect: { uri: 'https://chatgpt.com/connector_platform_oauth_redirect', host: 'chatgpt.com', isLocal: false },
        scopes: ['read', 'research'], user: { name: 'Administrador', username: 'admin' }, ticket: 't',
      } }),
    }));
    await page.goto('/autorizar-agente?response_type=code&client_id=hcc_1&scope=read+research');
    await expect(page.getByText(/Permítelo solo si acabas de iniciar tú esta conexión desde esa aplicación/)).toBeVisible();
    await expect(page.getByText(/cancelar pruebas, también las tuyas/)).toBeVisible();
    const report = await page.evaluate(() => {
      const w = document.documentElement.clientWidth;
      const small = [...document.querySelectorAll('main button')].filter((b) => b.getBoundingClientRect().height < 43.5).map((b) => b.textContent.trim());
      return { overflow: document.documentElement.scrollWidth - w, small };
    });
    expect(report).toEqual({ overflow: 0, small: [] });
    await shot(page, `permiso-${width}`);
    await context.close();
  });
}
