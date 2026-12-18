import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentAccessSection } from './AgentAccessSection';

const { agentAccessApi } = vi.hoisted(() => ({
  agentAccessApi: { status: vi.fn(), grants: vi.fn(), revoke: vi.fn() },
}));
vi.mock('../../../services/api', () => ({ agentAccessApi }));

const URL_MCP = 'https://hypercover.example/mcp';
const HOUR = 3_600_000;
const grant = (id, clientName, extra = {}) => ({
  id, clientName, scopes: ['read'], redirectHost: 'chatgpt.com', createdAt: Date.now() - 48 * HOUR, lastUsedAt: Date.now() - HOUR, ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  agentAccessApi.status.mockResolvedValue({ enabled: true, url: URL_MCP });
  agentAccessApi.grants.mockResolvedValue([]);
  agentAccessApi.revoke.mockResolvedValue(null);
});

describe('AgentAccessSection', () => {
  it('da la dirección con botón de copiar e instrucciones para ChatGPT, Claude y Claude Code', async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    render(<AgentAccessSection />);
    const field = await screen.findByLabelText('Dirección para conectar');
    expect(field.value).toBe(URL_MCP);
    expect(field.readOnly).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Copiar dirección' }));
    expect(writeText).toHaveBeenCalledWith(URL_MCP);
    expect((await screen.findByRole('status')).textContent).toContain('Dirección copiada');

    for (const app of ['ChatGPT', 'Claude', 'Claude Code']) expect(screen.getByText(app, { selector: 'summary *, summary' })).toBeTruthy();
    expect(screen.getByText(`claude mcp add --transport http hypercover ${URL_MCP}`)).toBeTruthy();
    expect(screen.getByText(/cambias la contraseña.*desconectan/i)).toBeTruthy();
  });

  it('con los agentes apagados en el servidor lo dice y no enseña una dirección que no funciona', async () => {
    agentAccessApi.status.mockResolvedValue({ enabled: false, url: null });
    render(<AgentAccessSection />);
    expect((await screen.findByText(/no está activado en este servidor/)).textContent).toBeTruthy();
    expect(screen.queryByLabelText('Dirección para conectar')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copiar dirección' })).toBeNull();
  });

  it('lista las aplicaciones con permisos y último uso, y agrupa las del mismo nombre', async () => {
    const onStatusChange = vi.fn();
    agentAccessApi.grants.mockResolvedValue([
      grant(3, 'ChatGPT', { scopes: ['read', 'research'] }),
      grant(2, 'Claude', { redirectHost: 'claude.ai', lastUsedAt: null }),
      grant(1, 'ChatGPT', { redirectHost: 'chatgpt.com' }),
    ]);
    render(<AgentAccessSection onStatusChange={onStatusChange} />);
    const chatgpt = await screen.findByRole('group', { name: 'ChatGPT chatgpt.com' });
    expect(within(chatgpt).getByText('2 conexiones')).toBeTruthy();
    expect(within(chatgpt).getAllByRole('listitem')).toHaveLength(2);
    expect(within(chatgpt).getByText('Investigar')).toBeTruthy();
    expect(within(chatgpt).getAllByText('Ver')).toHaveLength(2);
    expect(within(chatgpt).getAllByText(/Último uso: hace 1h/)).toHaveLength(2);
    const claude = screen.getByRole('group', { name: 'Claude claude.ai' });
    expect(within(claude).getByText('Sin usar todavía')).toBeTruthy();
    expect(within(claude).getByText(/claude\.ai/)).toBeTruthy();
    expect(onStatusChange).toHaveBeenLastCalledWith({ enabled: true, connected: 3 });
  });

  it('agrupa por nombre y sitio: otra con el mismo nombre que responde a otro sitio va aparte y avisada', async () => {
    agentAccessApi.grants.mockResolvedValue([
      grant(3, 'ChatGPT'), grant(2, 'ChatGPT', { redirectHost: 'chatgpt.example.net' }), grant(1, 'ChatGPT'),
    ]);
    render(<AgentAccessSection />);
    const real = await screen.findByRole('group', { name: 'ChatGPT chatgpt.com' });
    const other = screen.getByRole('group', { name: 'ChatGPT chatgpt.example.net' });
    expect(within(real).getAllByRole('listitem')).toHaveLength(2);
    expect(within(other).getAllByRole('listitem')).toHaveLength(1);
    expect(real.textContent).toMatch(/Hay otra aplicación llamada «ChatGPT» que responde a chatgpt\.example\.net/);
    expect(other.textContent).toMatch(/Hay otra aplicación llamada «ChatGPT» que responde a chatgpt\.com\./);
  });

  it('en este equipo cuenta como un solo sitio, sea cual sea el puerto; solo avisa si cambia el sitio real', async () => {
    agentAccessApi.grants.mockResolvedValue([
      grant(4, 'Claude Code', { redirectHost: '127.0.0.1:50001' }),
      grant(3, 'Claude Code', { redirectHost: 'localhost:50002' }),
      grant(2, 'Claude Code', { redirectHost: '[::1]:50003' }),
    ]);
    const { unmount } = render(<AgentAccessSection />);
    const local = await screen.findByRole('group', { name: 'Claude Code En este equipo' });
    expect(within(local).getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getAllByRole('group', { name: /^Claude Code/ })).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/Hay otra aplicación llamada/);
    expect(document.body.textContent).not.toMatch(/50001|50002|50003/);
    unmount();

    agentAccessApi.grants.mockResolvedValue([
      grant(4, 'Claude Code', { redirectHost: '127.0.0.1:50001' }),
      grant(3, 'Claude Code', { redirectHost: 'localhost:50002' }),
      grant(2, 'Claude Code', { redirectHost: 'otro.example' }),
    ]);
    render(<AgentAccessSection />);
    const mine = await screen.findByRole('group', { name: 'Claude Code En este equipo' });
    const other = screen.getByRole('group', { name: 'Claude Code otro.example' });
    expect(within(mine).getAllByRole('listitem')).toHaveLength(2);
    expect(mine.textContent).toMatch(/Hay otra aplicación llamada «Claude Code» que responde a otro\.example\./);
    expect(other.textContent).toMatch(/Hay otra aplicación llamada «Claude Code» que responde a este equipo\./);
  });

  it('funciona en navegadores sin URL.canParse (iOS 16)', async () => {
    class OldUrl extends URL {}
    Object.defineProperty(OldUrl, 'canParse', { value: undefined });
    vi.stubGlobal('URL', OldUrl);
    try {
      expect(URL.canParse).toBeUndefined();
      agentAccessApi.grants.mockResolvedValue([grant(2, 'Claude Code', { redirectHost: '127.0.0.1:50001' }), grant(1, 'Raro', { redirectHost: 'a b' })]);
      render(<AgentAccessSection />);
      expect(await screen.findByRole('group', { name: 'Claude Code En este equipo' })).toBeTruthy();
      expect(screen.getByRole('group', { name: 'Raro a b' })).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('con un solo sitio por nombre no avisa de nada', async () => {
    agentAccessApi.grants.mockResolvedValue([grant(2, 'ChatGPT'), grant(1, 'Claude', { redirectHost: 'claude.ai' })]);
    render(<AgentAccessSection />);
    await screen.findByRole('group', { name: 'ChatGPT chatgpt.com' });
    expect(document.body.textContent).not.toMatch(/Hay otra aplicación llamada/);
  });

  it('el nombre lo pone la aplicación: se enseña como texto, aislado y avisado', async () => {
    agentAccessApi.grants.mockResolvedValue([grant(1, '<img src=x onerror=alert(1)> Banco')]);
    const { container } = render(<AgentAccessSection />);
    const name = await screen.findByText('<img src=x onerror=alert(1)> Banco');
    expect(name.tagName).toBe('BDI');
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText(/nombre lo pone cada aplicación/)).toBeTruthy();
  });

  it('desconectar pide confirmación; cancelar no hace nada', async () => {
    const user = userEvent.setup();
    agentAccessApi.grants.mockResolvedValueOnce([grant(7, 'Claude')]).mockResolvedValue([]);
    render(<AgentAccessSection />);
    await user.click(await screen.findByRole('button', { name: 'Desconectar Claude' }));
    let dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toMatch(/dejará de poder entrar/i);
    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    expect(agentAccessApi.revoke).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Desconectar Claude' }));
    dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Desconectar' }));
    await waitFor(() => expect(agentAccessApi.revoke).toHaveBeenCalledWith(7));
    expect(await screen.findByText('Ninguna aplicación conectada')).toBeTruthy();
  });

  it('si desconectar falla lo dice y la conexión sigue en la lista', async () => {
    const user = userEvent.setup();
    agentAccessApi.grants.mockResolvedValue([grant(7, 'Claude')]);
    agentAccessApi.revoke.mockRejectedValue(Object.assign(new Error('Sin conexión'), { status: 0 }));
    render(<AgentAccessSection />);
    await user.click(await screen.findByRole('button', { name: 'Desconectar Claude' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Desconectar' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/No se pudo desconectar/);
    expect(screen.getByRole('button', { name: 'Desconectar Claude' })).toBeTruthy();
  });

  it('si no carga, lo dice y deja reintentar', async () => {
    const user = userEvent.setup();
    agentAccessApi.grants.mockRejectedValueOnce(new Error('caído'));
    render(<AgentAccessSection />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/No se pudieron cargar/);
    await user.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(await screen.findByText('Ninguna aplicación conectada')).toBeTruthy();
  });
});
