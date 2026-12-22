import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { activeShadowCount, approvalProblems, describeDuration, gapsSummary, shadowStatus, waiverProblem } from '../lib/deploy';
import { BotCard, NO_LIMITS, unmarkedAccountText } from './BotCard';
import { GateList } from './GateList';
import { LIMITS_NOTE, LiveRequestSheet, RejectRequestSheet } from './LiveRequestSheet';
import { ShadowCard } from './ShadowPanel';
import CONTRACT from '../../../../../e2e/fixtures/lab-deploy-contract.json';

const { labApi } = vi.hoisted(() => ({
  labApi: { getGates: vi.fn(), proposeLive: vi.fn(), approveLive: vi.fn(), rejectLive: vi.fn() },
}));
vi.mock('../../../services/api', () => ({ labApi }));

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 21, 12);
const inRouter = (node) => render(<MemoryRouter>{node}</MemoryRouter>);

const backtest = (extra = {}) => ({
  id: 'backtest', passed: false, waivable: true,
  current: { trades: 12, reservedNetPnl: 4, runId: 9, periodDays: 75, ageDays: 3, validRuns: 4, validRunsLast7Days: 3 },
  required: { trades: 30, reservedPct: 30, reservedNetPnlAbove: 0, minPeriodDays: 60, maxAgeDays: 30 },
  detail: 'La prueba 9 tiene 12 operaciones y necesita 30.', ...extra,
});
const shadowGate = (extra = {}) => ({
  id: 'shadow', passed: true, waivable: true, current: { days: 15, closedOperations: 11, shadowId: 5 }, required: { days: 14, closedOperations: 10 },
  detail: 'La sombra #5 lleva 15 días y 11 operaciones cerradas.', ...extra,
});
const accountGate = (extra = {}) => ({
  id: 'account', passed: true, waivable: false, current: { purpose: 'bots', hedgeUses: 0, otherLiveBots: 0, heldElsewhere: 0 },
  required: { purpose: 'bots' }, detail: 'Cuenta de bots, sin coberturas y sin otro bot activo en BTC.', ...extra,
});
const unassigned = accountGate({
  passed: false, current: { purpose: null }, detail: 'Esta cuenta no está asignada a bots. Asígnale el uso «Bots» en Cuentas, sin posiciones ni órdenes abiertas.',
});
const shadow = (extra = {}) => ({
  id: 5, mode: 'shadow', strategyId: 7, version: { id: 42, number: 2 }, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 2,
  marginMode: 'isolated', stopLossPct: 5, takeProfitPct: null,
  status: 'active', runtime: { nextRetryAt: null }, lastError: null, lastCandleAt: NOW - HOUR, createdAt: NOW - (15 * 24 * HOUR),
  shadow: { equityUsd: 1000, realizedPnl: 12.5, position: null, startedAt: NOW - (15 * 24 * HOUR), gaps: [], warning: null },
  evidence: { activeMs: 15 * 24 * HOUR, gapMs: 0, closedOperations: 11, fundingComplete: true }, ...extra,
});
const accounts = [
  { id: 1, alias: 'Robots', purpose: 'bots', address: `0x${'1'.repeat(40)}` },
  { id: 2, alias: 'Nueva', purpose: null, address: `0x${'2'.repeat(40)}` },
  { id: 3, alias: 'Coberturas', purpose: 'hedge', address: `0x${'3'.repeat(40)}` },
];

beforeEach(() => {
  Object.values(labApi).forEach((fn) => fn.mockReset());
});

describe('sombras en uso', () => {
  it('cuenta como el servidor: solo las activas, no las paradas por un fallo ni las detenidas', () => {
    expect(activeShadowCount([shadow(), shadow({ id: 6, status: 'error' }), shadow({ id: 7, status: 'stopped' }), shadow({ id: 8 })])).toBe(2);
    expect(activeShadowCount(undefined)).toBe(0);
  });
});

describe('requisitos', () => {
  it('cada requisito dice lo conseguido y lo que falta, con el motivo del servidor', () => {
    inRouter(<GateList gates={[backtest(), shadowGate(), accountGate()]} asset="BTC" />);
    const [test, live, account] = screen.getAllByRole('listitem');
    expect(within(test).getByText('Prueba con precios pasados')).toBeTruthy();
    expect(within(test).getByText('12 operaciones (mínimo 30)')).toBeTruthy();
    expect(within(test).getByText('Dura 75 días (mínimo 60)')).toBeTruthy();
    expect(within(test).getByText('La prueba 9 tiene 12 operaciones y necesita 30.')).toBeTruthy();
    expect(within(test).getByText('Falta')).toBeTruthy();
    expect(within(live).getByText('15 días (mínimo 14)')).toBeTruthy();
    expect(within(live).getByText('Cumplido')).toBeTruthy();
    expect(within(account).getByText('Cuenta para bots libre en BTC')).toBeTruthy();
    expect(within(account).getByText(/no admite excepción/)).toBeTruthy();
  });

  it('avisa de las pruebas repetidas, y que una sombra con huecos largos no cuenta', () => {
    inRouter(<GateList gates={[backtest(), shadowGate({ passed: false })]} asset="BTC" />);
    expect(screen.getByText(/Hay 4 pruebas válidas.*\(3 en los últimos 7 días\)/)).toBeTruthy();
    expect(screen.getByText(/sin velas más de 6 h/)).toBeTruthy();
  });

  it('con la cuenta sin marcar dice cómo arreglarlo, en Cuentas', () => {
    inRouter(<GateList gates={[unassigned]} asset="BTC" />);
    expect(screen.getByText(/Marca la cuenta con el uso «Bots»/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Cuentas' }).getAttribute('href')).toBe('/config?section=accounts');
  });

  it('con excepción se dice; sin cifras (un 400) solo el texto', () => {
    inRouter(<GateList gates={[{ id: 'backtest', passed: false, waivable: true, detail: 'Solo el texto.' }]} waived asset="BTC" />);
    expect(screen.getByText('Con excepción')).toBeTruthy();
    expect(screen.getByText('Solo el texto.')).toBeTruthy();
  });
});

describe('en palabras', () => {
  it('el motivo de una excepción pide 20 caracteres visibles', () => {
    expect(waiverProblem('')).toMatch(/20 caracteres/);
    expect(waiverProblem('   corto   ')).toBe('Faltan 15 caracteres (mínimo 20)');
    expect(waiverProblem('​'.repeat(30))).toMatch(/20 caracteres/);
    expect(waiverProblem('Lo he probado a mano y va bien')).toBeNull();
  });

  it('el estado de una sombra: al día, esperando velas, reintentando, parada, detenida', () => {
    expect(shadowStatus(shadow(), NOW).label).toBe('Al día');
    expect(shadowStatus(shadow({ lastCandleAt: NOW - (5 * HOUR) }), NOW)).toMatchObject({ label: 'Esperando velas', tone: 'warn' });
    expect(shadowStatus(shadow({ lastError: 'Hyperliquid no responde.', runtime: { nextRetryAt: NOW + (10 * 60_000) } }), NOW)).toMatchObject({ label: 'Reintentando' });
    expect(shadowStatus(shadow({ status: 'error', lastError: 'La estrategia falló.' }), NOW)).toMatchObject({ label: 'Parada por un fallo', tone: 'bad' });
    expect(shadowStatus(shadow({ status: 'stopped' }), NOW).label).toBe('Detenida');
  });

  it('huecos, duraciones y lo que pide quien aprueba', () => {
    expect(gapsSummary([{ from: 0, to: 7 * HOUR, reason: 'market_silent' }])).toEqual({ count: 1, totalMs: 7 * HOUR, reasons: ['mercado sin velas'] });
    expect(describeDuration(3 * 24 * HOUR + 4 * HOUR)).toBe('3 d y 4 h');
    expect(approvalProblems({ accountId: 1, sizeUsd: 100, leverage: 2, maxDailyLossUsd: 150 })).toEqual({ maxDailyLossUsd: 'No puede ser mayor que el tamaño' });
    expect(Object.keys(approvalProblems({}))).toEqual(['accountId', 'sizeUsd', 'leverage', 'maxDailyLossUsd']);
    const ok = { accountId: 1, sizeUsd: 100, leverage: 2, maxDailyLossUsd: 20 };
    expect(approvalProblems({ ...ok, stopLossPct: '0', takeProfitPct: '-1' })).toEqual({ stopLossPct: 'Entre 0 y 100, o vacío para no poner', takeProfitPct: 'Mayor que 0, o vacío para no poner' });
    expect(approvalProblems({ ...ok, stopLossPct: '' })).toEqual({ acceptNoStopLoss: 'Marca que lo entiendes o pon un stop loss' });
    expect(approvalProblems({ ...ok, stopLossPct: ' ', acceptNoStopLoss: true })).toEqual({});
  });
});

describe('sombra y real se distinguen por el texto', () => {
  it('una sombra dice «Sombra» y dinero simulado, sin cuenta; un bot real dice «Real» y dinero real', () => {
    const { unmount } = inRouter(<ShadowCard shadow={shadow({ shadow: { ...shadow().shadow, warning: 'BTC lleva 7 h sin velas.' } })} now={NOW} onStop={() => {}} />);
    const card = screen.getByRole('article', { name: 'Sombra #5' });
    expect(within(card).getByText('Sombra')).toBeTruthy();
    expect(within(card).getByText(/dinero simulado/)).toBeTruthy();
    expect(within(card).getByText(/No usa ninguna cuenta ni envía órdenes/)).toBeTruthy();
    expect(within(card).getByText('BTC lleva 7 h sin velas.')).toBeTruthy();
    expect(within(card).queryByText('Real')).toBeNull();
    expect(within(card).getByRole('link', { name: 'Ver la sombra #5 en la gráfica' }).getAttribute('href')).toBe('/trading-view?layer=shadow%3A5');
    unmount();
    inRouter(<BotCard bot={{ id: 12, status: 'active', asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 2, account: { alias: 'Robots' }, version: { id: 42, number: 2 }, gateExemptReason: 'pre_lab', maxSizeUsd: 100, maxLeverage: 2, maxDailyLossUsd: 20 }} />);
    expect(screen.getByText('Real')).toBeTruthy();
    expect(screen.getByText(/con dinero real/)).toBeTruthy();
    expect(screen.queryByText('Sombra')).toBeNull();
    expect(screen.getByText('Anterior al Laboratorio')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Ver el bot #12 en la gráfica' }).getAttribute('href')).toBe('/trading-view?layer=live%3A12');
    expect(screen.getByText(/Máximos aprobados: .*100.* por operación, x2, pérdida de .*20.* al día\. Para subirlos, «Pedir más»: es otra aprobación/)).toBeTruthy();
  });

  it('una sombra que detuvo una aplicación lo dice, con su nombre; si la detuvo la persona, no', () => {
    const { unmount } = inRouter(<ShadowCard shadow={shadow({ status: 'stopped', shadow: { ...shadow().shadow, stoppedAt: NOW, stoppedBy: { grantId: 3, app: 'Claude' } } })} now={NOW} />);
    expect(screen.getByText('La detuvo «Claude».')).toBeTruthy();
    unmount();
    inRouter(<ShadowCard shadow={shadow({ status: 'stopped', shadow: { ...shadow().shadow, stoppedAt: NOW, stoppedBy: null } })} now={NOW} />);
    expect(screen.queryByText(/La detuvo/)).toBeNull();
  });

  it('un bot en una cuenta sin marcar «Bots» sigue operando, pero pausado no se puede volver a activar', () => {
    const bot = { id: 18, status: 'active', asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 2, account: { alias: 'Vieja' }, version: { id: 42, number: 2 } };
    const { unmount } = inRouter(<BotCard bot={bot} account={{ id: 2, alias: 'Vieja', purpose: null }} />);
    expect(screen.getByText(/«Vieja» no está marcada «Bots»: el bot sigue operando, pero si lo pausas no podrás volver a activarlo/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Cuentas' }).getAttribute('href')).toBe('/config?section=accounts');
    unmount();
    expect(unmarkedAccountText({ ...bot, status: 'paused' }, { alias: 'Vieja', purpose: null })).toMatch(/Para activarlo, márcala/);
    expect(unmarkedAccountText(bot, { alias: 'Robots', purpose: 'bots' })).toBeNull();
    // La de coberturas tiene su propio aviso; sin saber la cuenta, nada.
    expect(unmarkedAccountText(bot, { alias: 'Coberturas', purpose: 'hedge' })).toBeNull();
    expect(unmarkedAccountText(bot, null)).toBeNull();
  });

  it('una sombra detenida se puede archivar; una activa, no (se detiene antes)', async () => {
    const onArchive = vi.fn();
    const { unmount } = inRouter(<ShadowCard shadow={shadow({ status: 'stopped' })} now={NOW} onStop={() => {}} onArchive={onArchive} />);
    await userEvent.click(screen.getByRole('button', { name: 'Archivar la sombra #5' }));
    expect(onArchive).toHaveBeenCalledWith(expect.objectContaining({ id: 5 }));
    expect(screen.queryByRole('button', { name: 'Detener la sombra #5' })).toBeNull();
    unmount();
    inRouter(<ShadowCard shadow={shadow()} now={NOW} onStop={() => {}} onArchive={onArchive} />);
    expect(screen.queryByRole('button', { name: 'Archivar la sombra #5' })).toBeNull();
  });

  it('un bot real parado también dice «Real», sin el borde de dinero en juego', () => {
    inRouter(<BotCard bot={{ id: 16, status: 'paused', asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 2, account: { alias: 'Robots' }, version: { id: 42, number: 2 }, gateExemptReason: null }} />);
    expect(screen.getByText('Real')).toBeTruthy();
    expect(screen.getByRole('article').className).not.toMatch(/real/);
  });

  it('un bot real con excepción dada desde Bots dice que no tiene máximos', () => {
    inRouter(<BotCard bot={{ id: 14, status: 'paused', asset: 'BTC', timeframe: '1h', sizeUsd: 50, leverage: 3, account: { alias: 'Robots' }, version: { id: 42, number: 2 }, gateExemptReason: 'excepcion' }} />);
    expect(screen.getByText(NO_LIMITS)).toBeTruthy();
    expect(NO_LIMITS).toMatch(/^Sin máximos aprobados/);
  });

  it('un bot anterior al Laboratorio sin versión no se presenta como listo', () => {
    inRouter(<BotCard bot={{ id: 13, status: 'paused', asset: 'ETH', timeframe: '1h', sizeUsd: 50, leverage: 1, account: { alias: 'Robots' }, version: null, gateExemptReason: 'pre_lab' }} />);
    expect(screen.getByText(/no tiene versión: no se puede activar así/)).toBeTruthy();
  });
});

describe('pasar a real', () => {
  const version = { id: 42, number: 2 };
  const open = (props = {}) => inRouter(
    <LiveRequestSheet version={version} asset="BTC" timeframe="1h" shadow={shadow()} accounts={accounts} onClose={vi.fn()} onDone={vi.fn()} {...props} />,
  );

  it('la confirmación enseña cuenta, activo, tamaño, apalancamiento y pérdida máxima, y que los límites quedan fijos', async () => {
    labApi.getGates.mockResolvedValue({ ready: true, gates: [backtest({ passed: true }), shadowGate(), accountGate()] });
    labApi.proposeLive.mockResolvedValue({ request: { id: 70 } });
    const onDone = vi.fn();
    labApi.approveLive.mockResolvedValue({ id: 31, status: 'draft' });
    open({ onDone });
    // Solo las cuentas de bots; las otras, con lo que hay que hacer.
    expect(screen.getByRole('radio', { name: /Robots/ })).toBeTruthy();
    expect(screen.queryByRole('radio', { name: /Coberturas/ })).toBeNull();
    expect(screen.getByText(/«Nueva» no está marcada/)).toBeTruthy();
    expect(screen.getByText(LIMITS_NOTE)).toBeTruthy();
    expect(screen.getByText(/el funding no/)).toBeTruthy();
    await waitFor(() => expect(labApi.getGates).toHaveBeenCalledWith({ versionId: 42, asset: 'BTC', timeframe: '1h', accountId: '1' }));
    await screen.findByText('Cuenta para bots libre en BTC');
    await userEvent.type(screen.getByLabelText(/^Pérdida máxima al día, USD/), '20');
    await userEvent.click(screen.getByRole('button', { name: 'Revisar' }));
    const summary = await screen.findByRole('heading', { name: 'Confirmar paso a real' });
    const dialog = summary.closest('[role="dialog"]');
    const row = (label) => within(dialog).getByText(label).closest('div');
    expect(within(row('Cuenta')).getByText(/Robots/)).toBeTruthy();
    expect(within(row('Activo')).getByText('BTC')).toBeTruthy();
    expect(within(row('Activo')).getByText(/Versión 2, velas de 1h/)).toBeTruthy();
    expect(within(row('Tamaño por operación')).getByText(/100/)).toBeTruthy();
    expect(within(row('Apalancamiento')).getByText('2x')).toBeTruthy();
    expect(within(row('Apalancamiento')).getByText(/50.*de margen/)).toBeTruthy();
    expect(within(row('Pérdida máxima al día')).getByText(/20/)).toBeTruthy();
    expect(within(row('Margen')).getByText('Aislado')).toBeTruthy();
    expect(within(row('Stop loss')).getByText('5 %')).toBeTruthy();
    expect(within(row('Take profit')).getByText('Sin take profit')).toBeTruthy();
    expect(within(dialog).getByText(/Este bot usará dinero real/)).toBeTruthy();
    expect(within(dialog).getByText(/no copia la de la sombra/)).toBeTruthy();
    // Hasta marcar «Entiendo que es dinero real» y escribir la contraseña, no se puede.
    const create = within(dialog).getByRole('button', { name: 'Crear el bot real' });
    expect(create.disabled).toBe(true);
    await userEvent.click(within(dialog).getByLabelText(/Entiendo que es dinero real/));
    expect(create.disabled).toBe(true);
    await userEvent.type(within(dialog).getByLabelText('Tu contraseña'), 'secreta');
    await userEvent.click(create);
    await waitFor(() => expect(onDone).toHaveBeenCalledWith({ id: 31, status: 'draft' }));
    expect(labApi.proposeLive).toHaveBeenCalledWith({ shadowId: 5, config: { accountId: 1, sizeUsd: 100, leverage: 2, maxDailyLossUsd: 20 } });
    expect(labApi.approveLive).toHaveBeenCalledWith(70, { accountId: 1, sizeUsd: 100, leverage: 2, maxDailyLossUsd: 20, marginMode: 'isolated', stopLossPct: 5, takeProfitPct: null, password: 'secreta' });
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('secreta');
  });

  it('con la contraseña mal se queda en la confirmación y deja volver a escribirla', async () => {
    labApi.getGates.mockResolvedValue({ ready: true, gates: [backtest({ passed: true }), shadowGate(), accountGate()] });
    labApi.proposeLive.mockResolvedValue({ request: { id: 70 } });
    labApi.approveLive.mockRejectedValueOnce(Object.assign(new Error('La contraseña no es correcta'), { status: 403, code: 'PASSWORD_WRONG' }));
    open();
    await screen.findByText('Cuenta para bots libre en BTC');
    await userEvent.type(screen.getByLabelText(/^Pérdida máxima al día, USD/), '20');
    await userEvent.click(screen.getByRole('button', { name: 'Revisar' }));
    const dialog = (await screen.findByRole('heading', { name: 'Confirmar paso a real' })).closest('[role="dialog"]');
    await userEvent.click(within(dialog).getByLabelText(/Entiendo que es dinero real/));
    await userEvent.type(within(dialog).getByLabelText('Tu contraseña'), 'mala');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Crear el bot real' }));
    expect(await within(dialog).findByText('La contraseña no es correcta')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Confirmar paso a real' })).toBeTruthy();
    expect(within(dialog).getByLabelText('Tu contraseña').value).toBe('');
  });

  it('margen, stop loss y take profit se ven y se confirman; sin stop loss, aviso y otra casilla', async () => {
    labApi.getGates.mockResolvedValue({ ready: true, gates: [backtest({ passed: true }), shadowGate(), accountGate()] });
    labApi.proposeLive.mockResolvedValue({ request: { id: 70 } });
    labApi.approveLive.mockResolvedValue({ id: 31, status: 'draft' });
    open();
    expect(screen.getByLabelText(/^Margen/).value).toBe('isolated');
    expect(screen.getByLabelText(/^Stop loss, %/).value).toBe('5');
    expect(screen.getByLabelText(/^Take profit, %/).value).toBe('');
    expect(screen.queryByLabelText(/Entiendo que el bot no tendrá stop loss/)).toBeNull();
    await screen.findByText('Cuenta para bots libre en BTC');
    await userEvent.type(screen.getByLabelText(/^Pérdida máxima al día, USD/), '20');
    await userEvent.selectOptions(screen.getByLabelText(/^Margen/), 'cross');
    await userEvent.clear(screen.getByLabelText(/^Stop loss, %/));
    await userEvent.type(screen.getByLabelText(/^Take profit, %/), '12');
    expect(screen.getByText(/Sin stop loss, nada cierra una posición/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Revisar' }));
    expect(await screen.findByText('Marca que lo entiendes o pon un stop loss')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Confirmar paso a real' })).toBeNull();
    await userEvent.click(screen.getByLabelText(/Entiendo que el bot no tendrá stop loss/));
    await userEvent.click(screen.getByRole('button', { name: 'Revisar' }));
    const dialog = (await screen.findByRole('heading', { name: 'Confirmar paso a real' })).closest('[role="dialog"]');
    const row = (label) => within(dialog).getByText(label).closest('div');
    expect(within(row('Margen')).getByText('Cruzado')).toBeTruthy();
    expect(within(row('Stop loss')).getByText('Sin stop loss')).toBeTruthy();
    expect(within(row('Take profit')).getByText('12 %')).toBeTruthy();
    await userEvent.click(within(dialog).getByLabelText(/Entiendo que es dinero real/));
    await userEvent.type(within(dialog).getByLabelText('Tu contraseña'), 'secreta');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Crear el bot real' }));
    await waitFor(() => expect(labApi.approveLive).toHaveBeenCalledWith(70, {
      accountId: 1, sizeUsd: 100, leverage: 2, maxDailyLossUsd: 20, marginMode: 'cross', stopLossPct: null, takeProfitPct: 12, acceptNoStopLoss: true, password: 'secreta',
    }));
    // Lo que se pide no lleva lo de la protección: eso se confirma al aprobar.
    expect(labApi.proposeLive).toHaveBeenCalledWith({ shadowId: 5, config: { accountId: 1, sizeUsd: 100, leverage: 2, maxDailyLossUsd: 20 } });
  });

  it('una solicitud que ya existe parte de lo que guardó de la sombra', async () => {
    labApi.getGates.mockResolvedValue({ ready: true, gates: [backtest({ passed: true }), shadowGate(), accountGate()] });
    open({ request: { id: 70, shadowId: 5, config: { accountId: 1, sizeUsd: 80, leverage: 3, maxDailyLossUsd: 15 }, shadowValues: { marginMode: 'cross', stopLossPct: 3, takeProfitPct: 9 } } });
    expect(screen.getByLabelText(/^Margen/).value).toBe('cross');
    expect(screen.getByLabelText(/^Stop loss, %/).value).toBe('3');
    expect(screen.getByLabelText(/^Take profit, %/).value).toBe('9');
  });

  it('la excepción exige motivo, y solo para la prueba o la sombra', async () => {
    labApi.getGates.mockResolvedValue({ ready: false, gates: [backtest(), shadowGate(), accountGate()] });
    open();
    await screen.findByText('Prueba con precios pasados');
    await userEvent.type(screen.getByLabelText(/^Pérdida máxima al día, USD/), '20');
    await userEvent.click(screen.getByRole('button', { name: 'Revisar' }));
    expect(await screen.findByText(/Explica por qué, en 20 caracteres/)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Confirmar paso a real' })).toBeNull();
    await userEvent.type(screen.getByLabelText(/Motivo \(obligatorio\)/), 'Lo he seguido a mano y lo acepto');
    await userEvent.click(screen.getByRole('button', { name: 'Revisar' }));
    expect(await screen.findByRole('heading', { name: 'Confirmar paso a real' })).toBeTruthy();
    expect(screen.getByText(/Con excepción: «Lo he seguido a mano y lo acepto»/)).toBeTruthy();
  });

  it('si la sesión caduca a mitad, al volver sigue lo escrito, motivo incluido; al cancelar se olvida', async () => {
    localStorage.setItem('hl_user', JSON.stringify({ id: 1 }));
    try {
      labApi.getGates.mockResolvedValue({ ready: false, gates: [backtest(), shadowGate(), accountGate()] });
      const first = open();
      await screen.findByText('Prueba con precios pasados');
      await userEvent.type(screen.getByLabelText(/^Pérdida máxima al día, USD/), '20');
      await userEvent.type(screen.getByLabelText(/Motivo \(obligatorio\)/), 'Lo he seguido a mano y lo acepto');
      first.unmount(); // el 401 cierra la sesión y la hoja desaparece
      const onClose = vi.fn();
      const second = open({ onClose });
      expect((await screen.findByLabelText(/Motivo \(obligatorio\)/)).value).toBe('Lo he seguido a mano y lo acepto');
      expect(screen.getByLabelText(/^Pérdida máxima al día, USD/).value).toBe('20');
      await userEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
      expect(onClose).toHaveBeenCalled();
      second.unmount();
      open();
      expect(screen.getByLabelText(/^Pérdida máxima al día, USD/).value).toBe('');
    } finally {
      localStorage.removeItem('hl_user');
      sessionStorage.clear();
    }
  });

  it('si falla el de cuenta no hay excepción ni se puede seguir', async () => {
    labApi.getGates.mockResolvedValue({ ready: false, gates: [backtest(), shadowGate(), unassigned] });
    open();
    await screen.findAllByText(/Asígnale el uso «Bots»/);
    expect(screen.queryByLabelText(/Motivo/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Revisar' }).disabled).toBe(true);
  });

  it('una solicitud de una aplicación solo la aprueba la persona: se abre con lo propuesto y pide confirmarlo igual', async () => {
    labApi.getGates.mockResolvedValue({ ready: true, gates: [backtest({ passed: true }), shadowGate(), accountGate()] });
    open({ request: { id: 70, shadowId: 5, createdByGrantId: 9, note: 'Lista para real', config: { accountId: 1, sizeUsd: 80, leverage: 3, maxDailyLossUsd: 15 } } });
    expect(screen.getByText(/La pidió una aplicación conectada/)).toBeTruthy();
    expect(screen.getByText(/Solo tú puedes aprobarla/)).toBeTruthy();
    expect(screen.getByLabelText(/^Tamaño por operación, USD/).value).toBe('80');
    expect(screen.getByLabelText(/^Pérdida máxima al día, USD/).value).toBe('15');
    expect(labApi.approveLive).not.toHaveBeenCalled();
    await screen.findByText('Cuenta para bots libre en BTC');
    await userEvent.click(screen.getByRole('button', { name: 'Revisar' }));
    await screen.findByRole('heading', { name: 'Confirmar paso a real' });
    expect(labApi.approveLive).not.toHaveBeenCalled();
    expect(labApi.proposeLive).not.toHaveBeenCalled();
  });

  it('si el servidor rechaza por los requisitos, vuelve al paso 1 con los de ahora', async () => {
    labApi.getGates.mockResolvedValue({ ready: true, gates: [backtest({ passed: true }), shadowGate(), accountGate()] });
    labApi.proposeLive.mockResolvedValue({ request: { id: 70 } });
    labApi.approveLive.mockRejectedValue(Object.assign(new Error('No cumple los requisitos para operar en real'), {
      status: 400, details: { gates: [{ id: 'shadow', passed: false, waivable: true, detail: 'La sombra #5 se paró.' }] },
    }));
    open();
    await screen.findByText('Cuenta para bots libre en BTC');
    await userEvent.type(screen.getByLabelText(/^Pérdida máxima al día, USD/), '20');
    await userEvent.click(screen.getByRole('button', { name: 'Revisar' }));
    await userEvent.click(await screen.findByLabelText(/Entiendo que es dinero real/));
    await userEvent.type(screen.getByLabelText('Tu contraseña'), 'secreta');
    await userEvent.click(screen.getByRole('button', { name: 'Crear el bot real' }));
    expect(await screen.findByText('La sombra #5 se paró.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Revisar' })).toBeTruthy();
    // Las cifras de antes no se quedan junto al texto nuevo.
    expect(screen.queryByText('15 días (mínimo 14)')).toBeNull();
  });

  it('rechazar pide un motivo', async () => {
    const onDone = vi.fn();
    labApi.rejectLive.mockResolvedValue({ id: 70, status: 'rejected' });
    inRouter(<RejectRequestSheet request={{ id: 70, shadowId: 5 }} onClose={vi.fn()} onDone={onDone} />);
    await userEvent.click(screen.getByRole('button', { name: 'Rechazar' }));
    expect(screen.getByText(/Escribe el motivo/)).toBeTruthy();
    expect(labApi.rejectLive).not.toHaveBeenCalled();
    await userEvent.type(screen.getByLabelText(/Motivo/), 'Aún no');
    await userEvent.click(screen.getByRole('button', { name: 'Rechazar' }));
    await waitFor(() => expect(labApi.rejectLive).toHaveBeenCalledWith(70, 'Aún no'));
    expect(onDone).toHaveBeenCalled();
  });
});

describe('contrato con el servidor (e2e/fixtures/lab-deploy-contract.json, lo genera una prueba del servidor)', () => {
  it('lo que se lee de los requisitos, la sombra y el bot existe en lo que manda', () => {
    const reads = {
      backtest: ['current.trades', 'current.runId', 'current.periodDays', 'current.ageDays', 'current.reservedNetPnl', 'current.validRuns', 'current.validRunsLast7Days',
        'required.trades', 'required.minPeriodDays', 'required.maxAgeDays', 'required.reservedPct', 'passed', 'waivable', 'detail'],
      shadow: ['current.days', 'current.closedOperations', 'required.days', 'required.closedOperations', 'passed', 'waivable', 'detail'],
      account: ['current.purpose', 'passed', 'waivable', 'detail'],
    };
    for (const [id, paths] of Object.entries(reads)) expect(CONTRACT.gates[id]).toEqual(expect.arrayContaining(paths));
    expect(CONTRACT.shadow).toEqual(expect.arrayContaining([
      'id', 'status', 'asset', 'timeframe', 'sizeUsd', 'leverage', 'lastError', 'lastCandleAt', 'createdAt', 'runtime.nextRetryAt', 'version.id', 'version.number',
      'shadow.equityUsd', 'shadow.realizedPnl', 'shadow.position', 'shadow.startedAt', 'shadow.gaps', 'shadow.warning',
      'evidence.activeMs', 'evidence.gapMs', 'evidence.closedOperations', 'evidence.fundingComplete',
    ]));
    expect(CONTRACT.bot.keys).toEqual(expect.arrayContaining(['maxSizeUsd', 'maxLeverage', 'maxDailyLossUsd', 'gateExemptReason']));
    expect(CONTRACT.policy).toContain('maxActiveShadows');
  });
});
