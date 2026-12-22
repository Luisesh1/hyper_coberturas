import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import BotList from './BotList';
import { normalizeBot } from './botView';

const NOW = new Date(2026, 11, 22, 12, 0, 0).getTime();
const bot = (extra) => normalizeBot({ id: 1, name: 'Bot uno', mode: 'shadow', underlying: 'BTC', params: {}, ...extra });

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('tarjeta del bot: tiempo activo', () => {
  it.each([false, true])('muestra cuánto lleva activo desde que se creó (móvil: %s)', (mobile) => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    render(<BotList bots={[bot({ createdAt: NOW - (4 * 24 + 7) * 3600000 })]} onSelect={() => {}} mobile={mobile} />);
    expect(screen.getByText('4 d 7 h').parentElement.textContent).toBe('Activo 4 d 7 h');
  });

  it('sin fecha de creación no muestra la línea', () => {
    render(<BotList bots={[bot({})]} onSelect={() => {}} />);
    expect(screen.queryByText(/Activo/)).toBeNull();
  });
});
