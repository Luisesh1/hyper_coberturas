import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCopies, removeCopy, writeCopy } from './unsavedCopies';

const copy = (id, form = { scriptSource: `codigo ${id}` }) => ({ id, at: 1, form });

describe('copias de lo que no se ha guardado', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it('son de un usuario y de un sitio, y cada pestaña tiene la suya', () => {
    writeCopy(1, 'estrategia:7', copy('a'));
    writeCopy(1, 'estrategia:7', copy('b'));
    writeCopy(1, 'estrategia:7', copy('a', { scriptSource: 'nuevo' }));
    expect(readCopies(1, 'estrategia:7').map(({ id, form }) => [id, form.scriptSource])).toEqual([['a', 'nuevo'], ['b', 'codigo b']]);
    expect(readCopies(2, 'estrategia:7')).toEqual([]);
    expect(readCopies(1, 'estrategia:8')).toEqual([]);
    removeCopy(1, 'estrategia:7', 'a');
    removeCopy(1, 'estrategia:7', 'b');
    expect(localStorage.length).toBe(0);
  });

  it('sin usuario no se guarda nada', () => {
    expect(writeCopy(null, 'estrategia:7', copy('a'))).toBe(false);
    expect(localStorage.length).toBe(0);
  });

  it.each([
    `const k = '0x${'ab'.repeat(32)}'`, `clave ${'1f'.repeat(32)}`, 'const apiKey = "abcd"', "{ privateKey: 'x1' }", '{"secret": "x"}', 'password = `hola`',
  ])('nunca guarda algo que parezca una clave: %s', (scriptSource) => {
    expect(writeCopy(1, 'estrategia:7', copy('a', { scriptSource }))).toBe(false);
    expect(localStorage.length).toBe(0);
  });

  it('un código normal no se confunde con una clave', () => {
    expect(writeCopy(1, 'estrategia:7', copy('a', { scriptSource: 'const key = candles.map((c) => c.close); // sin secretos: 0xabc' }))).toBe(true);
  });

  it('con el navegador lleno hace sitio y reintenta; si no puede, lo dice', () => {
    const real = Storage.prototype.setItem;
    let full = true;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function set(key, value) {
      if (full) throw new DOMException('lleno', 'QuotaExceededError');
      real.call(this, key, value);
    });
    expect(writeCopy(1, 'x', copy('a'), () => false)).toBe(false);
    expect(writeCopy(1, 'x', copy('a'), () => { full = false; return true; })).toBe(true);
  });
});
