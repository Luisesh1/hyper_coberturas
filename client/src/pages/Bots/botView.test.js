import { describe, expect, it } from 'vitest';
import { buildBot } from './test/fixtures';
import { MIXED_ACCOUNT_TEXT, archiveBlock, describeMixedAccount, updateBlock } from './botView';

const managedPosition = { side: 'long', size: 1, openedAt: 1 };
const mixed = (overrides = {}) => buildBot({ status: 'paused', runtime: { systemPauseReason: 'mixed_account' }, ...overrides });

describe('updateBlock', () => {
  it.each([
    ['activo', { status: 'active' }, /pausa el bot/i],
    ['activo con posición', { status: 'active', managedPosition }, /cierra su posición/i],
    ['con posición', { status: 'paused', managedPosition }, /posición abierta/i],
    ['pausa a medio guardar', { status: 'active', pendingStop: 'paused' }, /guardando/i],
    ['estrategia archivada', { status: 'paused', strategy: { archived: true } }, /archivada/i],
  ])('%s: lo impide y dice por qué', (_name, bot, reason) => {
    expect(updateBlock(buildBot(bot))).toMatch(reason);
  });

  it('pausado y sin posición se puede actualizar', () => {
    expect(updateBlock(buildBot({ status: 'paused' }))).toBeNull();
  });
});

describe('archiveBlock', () => {
  it('pide detenerlo o cerrar la posición', () => {
    expect(archiveBlock(buildBot({ status: 'active' }))).toMatch(/detén/i);
    expect(archiveBlock(buildBot({ status: 'paused', managedPosition }))).toMatch(/cierra su posición/i);
    expect(archiveBlock(buildBot({ status: 'stopped' }))).toBeNull();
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
