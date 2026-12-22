import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { agentConsentApi, authApi } from '../services/api';
import { clearSession, setSession } from '../services/sessionStore';
import { AuthProvider } from '../context/AuthContext';
import AgentConsentPage, { browser } from './AgentConsentPage';

const REQUEST = {
  response_type: 'code', client_id: 'hcc_1', redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', scope: 'read research',
  code_challenge: 'c'.repeat(43), code_challenge_method: 'S256', resource: 'https://bots.test/mcp', state: 'a+b/c=&d é',
};
const SHOWN = {
  client: { name: 'ChatGPT' }, redirect: { uri: REQUEST.redirect_uri, host: 'chatgpt.com', isLocal: false },
  scopes: ['read', 'research'], user: { name: 'Ana', username: 'ana' }, ticket: 'justificante',
};
const ANA = { token: 't', user: { id: 1, username: 'ana', name: 'Ana', role: 'user' } };

const open = (request = REQUEST) => {
  window.history.replaceState(null, '', `/autorizar-agente?${new URLSearchParams(request)}`);
  return render(<AuthProvider><AgentConsentPage /></AuthProvider>);
};
const approve = () => screen.findByRole('button', { name: 'Permitir acceso' });

describe('AgentConsentPage', () => {
  let preview;
  let decide;
  let leave;

  beforeEach(() => {
    vi.restoreAllMocks();
    setSession(ANA);
    preview = vi.spyOn(agentConsentApi, 'preview').mockResolvedValue(SHOWN);
    decide = vi.spyOn(agentConsentApi, 'decide').mockResolvedValue({ redirectTo: 'https://chatgpt.com/vuelta?code=1' });
    leave = vi.spyOn(browser, 'leaveTo').mockImplementation(() => {});
  });

  it('enseña la aplicación, a dónde vuelve, los permisos y la persona, sin aprobar nada', async () => {
    open();
    await approve();
    expect(screen.getByText('«ChatGPT»')).toBeTruthy();
    expect(screen.getByText('chatgpt.com')).toBeTruthy();
    expect(screen.getByText(/Ana/)).toBeTruthy();
    expect(screen.getByText(/Ver tus estrategias/)).toBeTruthy();
    expect(screen.getByText(/Crear estrategias y versiones/)).toBeTruthy();
    expect(screen.getByText(/No puede mover dinero/)).toBeTruthy();
    expect(screen.getByText(/Seguirá conectada hasta que la desconectes en Ajustes › Acceso de agentes/)).toBeTruthy();
    expect(preview.mock.calls[0][0]).toEqual(REQUEST);
    expect(decide).not.toHaveBeenCalled();
    expect(leave).not.toHaveBeenCalled();
  });

  it('con solo lectura no promete que pueda crear', async () => {
    preview.mockResolvedValue({ ...SHOWN, scopes: ['read'] });
    open({ ...REQUEST, scope: 'read' });
    await approve();
    expect(screen.queryByText(/Crear estrategias y versiones/)).toBeNull();
  });

  it('el nombre de la aplicación es solo texto', async () => {
    preview.mockResolvedValue({ ...SHOWN, client: { name: '<img src=x onerror=alert(1)> **HyperCover oficial**' } });
    const { container } = open();
    await approve();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('«<img src=x onerror=alert(1)> **HyperCover oficial**»')).toBeTruthy();
    expect(screen.getByText(/nombre lo ha puesto la propia aplicación/)).toBeTruthy();
  });

  it('avisa siempre de que solo se permita si la conexión la empezó la persona', async () => {
    open();
    const warning = await screen.findByText(/Permítelo solo si acabas de iniciar tú esta conexión/);
    expect(warning.textContent).toMatch(/chatgpt\.com/);
    expect(warning.textContent).toMatch(/enlace que te ha enviado otra persona/);
  });

  it('avisa si la respuesta va a un programa del equipo', async () => {
    preview.mockResolvedValue({ ...SHOWN, redirect: { uri: 'http://localhost:3118/callback', host: 'localhost:3118', isLocal: true } });
    open();
    const warning = await screen.findByText(/programa de este equipo/);
    expect(warning.textContent).toMatch(/Permítelo solo si acabas de iniciar tú esta conexión/);
  });

  it('proponer pasar a real dice que solo deja una solicitud que aprueba la persona', async () => {
    preview.mockResolvedValue({ ...SHOWN, scopes: ['read', 'propose'] });
    open({ ...REQUEST, scope: 'read propose' });
    await approve();
    expect(screen.getByText(/Proponer que una estrategia pase a real/)).toBeTruthy();
    expect(screen.getByText(/Solo deja una solicitud: tú eliges la cuenta y los valores, y la apruebas o la rechazas en esta web, con tu sesión\./)).toBeTruthy();
    expect(screen.getByText(/No puede crear ni activar un bot real/)).toBeTruthy();
    expect(screen.queryByText(/Crear estrategias y versiones/)).toBeNull();
  });

  it('dice que investigar incluye cancelar pruebas, también las tuyas', async () => {
    open();
    expect(await screen.findByText(/cancelar pruebas, también las tuyas/)).toBeTruthy();
  });

  it.each([['Permitir acceso', 'approve'], ['Rechazar', 'deny']])('%s manda la decisión una vez y sale', async (name, decision) => {
    open();
    const button = await screen.findByRole('button', { name });
    await userEvent.dblClick(button);
    await waitFor(() => expect(leave).toHaveBeenCalledWith('https://chatgpt.com/vuelta?code=1'));
    expect(decide.mock.calls).toEqual([[REQUEST, 'justificante', decision]]);
    expect(screen.queryByRole('button', { name: 'Permitir acceso' })).toBeNull();
  });

  it('iniciar sesión antes no pierde ni cambia la petición', async () => {
    clearSession();
    vi.spyOn(authApi, 'login').mockResolvedValue(ANA);
    open();
    expect(preview).not.toHaveBeenCalled();
    await userEvent.type(screen.getByPlaceholderText('admin'), 'ana');
    await userEvent.type(screen.getByPlaceholderText('••••••••'), 'clave');
    await userEvent.click(screen.getByRole('button', { name: 'Entrar' }));
    await approve();
    expect(preview.mock.calls[0][0]).toEqual(REQUEST);
  });

  it('usar otra cuenta cierra la sesión y conserva la petición', async () => {
    open();
    await approve();
    await userEvent.click(screen.getByRole('button', { name: 'Usar otra cuenta' }));
    expect(screen.getByRole('button', { name: 'Entrar' })).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('state')).toBe(REQUEST.state);
  });

  it('si la petición caducó, se puede volver a cargar', async () => {
    decide.mockRejectedValueOnce(Object.assign(new Error('Ha estado abierta demasiado tiempo'), { code: 'CONSENT_EXPIRED', status: 400 }));
    open();
    await userEvent.click(await approve());
    expect(await screen.findByText(/demasiado tiempo/)).toBeTruthy();
    expect(leave).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Volver a cargar' }));
    await approve();
    expect(preview).toHaveBeenCalledTimes(2);
  });

  it('una petición no válida se explica y no se puede aprobar', async () => {
    preview.mockRejectedValue(Object.assign(new Error('La petición de acceso no es válida.'), { status: 400 }));
    open({});
    expect(await screen.findByText(/no es válida/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Permitir acceso' })).toBeNull();
  });

  it('dentro de otra página no enseña ni pide nada', () => {
    vi.spyOn(browser, 'isFramed').mockReturnValue(true);
    open();
    expect(screen.getByText(/Abre esta página en su propia ventana/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(preview).not.toHaveBeenCalled();
  });
});
