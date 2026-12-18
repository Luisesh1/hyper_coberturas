import { afterEach, beforeAll, vi } from 'vitest';
import { cleanup, configure } from '@testing-library/react';

// Lo que tarda en aparecer algo depende de la máquina: jsdom pinta con la CPU, y en
// CI (dos núcleos) o con otras pruebas en marcha, un formulario grande pasa del
// segundo que espera findBy/waitFor por defecto. Esperar más no cambia lo que se
// comprueba: solo cuánto se tarda en declarar que no llegó.
configure({ asyncUtilTimeout: 10_000 });

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});
