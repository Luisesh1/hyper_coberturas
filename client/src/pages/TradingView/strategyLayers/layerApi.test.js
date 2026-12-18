import { describe, expect, it } from 'vitest';
import { describeError } from './layerApi';

const failure = (code) => Object.assign(new Error('texto del servidor'), { code, status: 503 });

describe('describeError', () => {
  it('el ejecutor caído dice que no responde', () => {
    expect(describeError(failure('RUNNER_UNAVAILABLE'))).toMatch(/no responde/);
  });
  it('un script muerto por memoria o parado por la máquina lo dice, sin «no responde»', () => {
    const killed = describeError(failure('RUNNER_KILLED'));
    const busy = describeError(failure('RUNNER_BUSY'));
    expect(killed).toMatch(/memoria/);
    expect(busy).toMatch(/muy ocupada/);
    for (const text of [killed, busy]) expect(text).not.toMatch(/no responde/);
  });
});
