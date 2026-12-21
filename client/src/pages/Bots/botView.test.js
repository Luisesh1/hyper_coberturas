import { describe, expect, it } from 'vitest';
import { buildBot } from './test/fixtures';
import {
  MIXED_ACCOUNT_TEXT, activateBlock, archiveBlock, describeMixedAccount, executionLabel, needsParityConsent, updateBlock,
} from './botView';

const managedPosition = { side: 'long', size: 1, openedAt: 1 };
const mixed = (overrides = {}) => buildBot({ status: 'paused', runtime: { systemPauseReason: 'mixed_account' }, ...overrides });

describe('updateBlock', () => {
  it.each([
    ['activo', { status: 'active' }, /pausa el bot/i],
    ['activo con posición', { status: 'active', managedPosition }, /cierra su posición/i],
    ['pausa a medio guardar', { status: 'active', pendingStop: 'paused' }, /guardando/i],
    ['estrategia archivada', { status: 'paused', strategy: { archived: true } }, /archivada/i],
  ])('%s: lo impide y dice por qué', (_name, bot, reason) => {
    expect(updateBlock(buildBot(bot))).toMatch(reason);
  });

  it('pausado se puede pedir: si sigue habiendo posición, lo sabe el servidor', () => {
    for (const position of [null, managedPosition]) expect(updateBlock(buildBot({ status: 'paused', managedPosition: position }))).toBeNull();
  });
});

describe('archiveBlock', () => {
  it('pide detenerlo; con él parado, decide el servidor', () => {
    expect(archiveBlock(buildBot({ status: 'active' }))).toMatch(/detén/i);
    expect(archiveBlock(buildBot({ status: 'paused', managedPosition }))).toBeNull();
    expect(archiveBlock(buildBot({ status: 'stopped' }))).toBeNull();
  });
});

describe('activateBlock', () => {
  const activationBlock = { code: 'BOT_LIVE_ACTIVATION_DISABLED', message: 'Desactivado en este servidor.' };
  it('lo que diga el servidor manda sobre lo que el usuario sí puede arreglar', () => {
    expect(activateBlock(buildBot({ activationBlock }), { purpose: 'hedge' }, true)).toBe(activationBlock.message);
    expect(activateBlock(buildBot(), { purpose: 'bots' })).toBeNull();
  });
});

describe('describeMixedAccount', () => {
  it('usa el texto fijo, sin enseñar el motivo interno', () => {
    expect(describeMixedAccount(mixed(), { purpose: 'hedge' })).toBe(MIXED_ACCOUNT_TEXT);
  });

  it('conserva lo que añadió el servidor, como una posición sin SL/TP', () => {
    const lastError = `${MIXED_ACCOUNT_TEXT} Su posición LONG no tiene SL.`;
    expect(describeMixedAccount(mixed({ lastError }), { purpose: 'hedge' })).toBe(lastError);
  });

  it('con una cuenta dudosa muestra la explicación del servidor', () => {
    const lastError = 'Tienes coberturas sin cuenta reconocible y podrían estar en la de este bot.';
    expect(describeMixedAccount(mixed({ lastError }), { purpose: null })).toBe(lastError);
  });

  it('no avisa si el bot ya usa una cuenta para bots, ni si la pausa es por otra cosa', () => {
    expect(describeMixedAccount(mixed(), { purpose: 'bots' })).toBeNull();
    expect(describeMixedAccount(buildBot({ runtime: { systemPauseReason: 'Sin velas' } }), { purpose: 'bots' })).toBeNull();
  });

  it('una cuenta que ahora es de coberturas también avisa, aunque el bot no se haya pausado por eso', () => {
    expect(describeMixedAccount(buildBot({ status: 'paused' }), { purpose: 'hedge' })).toBe(MIXED_ACCOUNT_TEXT);
    const active = describeMixedAccount(buildBot({ status: 'active' }), { purpose: 'hedge' });
    expect(active).toMatch(/se rechazan/);
    expect(active).not.toMatch(/Nadie gestiona/);
  });
});

describe('executionLabel', () => {
  it('nombra la anterior y la nueva, y una que no conoce como desconocida', () => {
    expect(executionLabel({ executionProfile: 'legacy' })).toBe('Ejecución anterior');
    expect(executionLabel({ executionProfile: 'parity' })).toBe('Ejecución nueva');
    expect(executionLabel({ executionProfile: 'parity-v9' })).toBe('Ejecución desconocida');
  });
});

describe('needsParityConsent', () => {
  it('solo avisa si guardar pasa el bot a la ejecución nueva, y con el servidor sin ella no lo hace', () => {
    expect(needsParityConsent({ executionProfile: 'legacy' })).toBe(true);
    expect(needsParityConsent({ executionProfile: 'legacy', parityEnabled: true })).toBe(true);
    expect(needsParityConsent({ executionProfile: 'legacy', parityEnabled: false })).toBe(false);
    expect(needsParityConsent({ executionProfile: 'parity', parityEnabled: true })).toBe(false);
    expect(needsParityConsent(null)).toBe(false);
  });
});
