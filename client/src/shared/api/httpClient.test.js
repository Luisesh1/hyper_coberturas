import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttpClient } from './httpClient';

const unauthorized = () => new Response(JSON.stringify({ success: false, error: 'Sesión inválida' }), { status: 401 });

describe('httpClient: 401', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('cierra la sesión si el 401 llega con la sesión de ahora', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => unauthorized()));
    const onUnauthorized = vi.fn();
    const request = createHttpClient({ baseUrl: '', getToken: () => 'actual', onUnauthorized });
    await expect(request('GET', '/x')).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('no cierra la sesión nueva por una petición que salió con la anterior', async () => {
    let token = 'antigua';
    let answer;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { answer = resolve; })));
    const onUnauthorized = vi.fn();
    const request = createHttpClient({ baseUrl: '', getToken: () => token, onUnauthorized });
    const pending = request('GET', '/x');
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer antigua');
    token = 'nueva'; // la persona cambió su contraseña y recibió otra sesión
    answer(unauthorized());
    await expect(pending).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});
