import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import UsersPage from './UsersPage';

const { usersApi, addNotification } = vi.hoisted(() => ({
  usersApi: { getAll: vi.fn(), update: vi.fn(), create: vi.fn(), setRole: vi.fn(), setActive: vi.fn() },
  addNotification: vi.fn(),
}));
vi.mock('../../services/api', () => ({ usersApi }));
vi.mock('../../context/AuthContext', () => ({ useAuth: () => ({ user: { userId: 1 } }) }));
vi.mock('../../context/TradingContext', () => ({ useTradingContext: () => ({ addNotification }) }));
vi.mock('../../services/sessionStore', () => ({ readSession: () => ({ user: { userId: 1 } }), setSession: vi.fn() }));

const ME = { id: 1, username: 'root', name: 'Root', role: 'superuser', active: true, createdAt: 1 };
const OTHER = { id: 2, username: 'ana', name: 'Ana', role: 'user', active: true, createdAt: 1 };

async function openEditor(name) {
  // Las tarjetas salen en el orden de la lista: ME, OTHER.
  const buttons = await screen.findAllByRole('button', { name: 'Editar' });
  await userEvent.click(buttons[name === 'root' ? 0 : 1]);
  return screen.getByRole('dialog');
}

describe('cambiar la contraseña desde Usuarios', () => {
  beforeEach(() => {
    usersApi.getAll.mockResolvedValue([ME, OTHER]);
    usersApi.update.mockImplementation(async (id, payload) => ({ ...(id === 1 ? ME : OTHER), name: payload.name }));
  });

  // jsdom no trae scrollIntoView: el test que lo simula lo deja; se quita aunque falle.
  afterEach(() => { delete Element.prototype.scrollIntoView; });

  it('la propia pide la actual y la envía con la nueva', async () => {
    render(<UsersPage />);
    const dialog = await openEditor('root');
    expect(within(dialog).queryByLabelText('Contraseña actual')).toBeNull();
    await userEvent.type(within(dialog).getByLabelText('Nueva contraseña'), 'nueva-1234');
    const current = within(dialog).getByLabelText('Contraseña actual');
    expect(current.getAttribute('autocomplete')).toBe('current-password');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Guardar cambios' }));
    expect(within(dialog).getByText(/escribe tu contraseña actual/i)).toBeTruthy();
    expect(usersApi.update).not.toHaveBeenCalled();

    await userEvent.type(current, 'vieja');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Guardar cambios' }));
    expect(usersApi.update).toHaveBeenCalledWith(1, { name: 'Root', password: 'nueva-1234', currentPassword: 'vieja' });
  });

  it('si la actual no es, lo dice y deja el formulario abierto', async () => {
    usersApi.update.mockRejectedValueOnce(Object.assign(new Error('La contraseña no es correcta'), { code: 'PASSWORD_WRONG' }));
    render(<UsersPage />);
    const dialog = await openEditor('root');
    await userEvent.type(within(dialog).getByLabelText('Nueva contraseña'), 'nueva-1234');
    await userEvent.type(within(dialog).getByLabelText('Contraseña actual'), 'mala');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Guardar cambios' }));
    expect(await within(dialog).findByText('La contraseña no es correcta')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBe(dialog);
  });

  it('el error se trae a la vista: en un movil puede quedar debajo del teclado', async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = function scrollIntoView() { scrolled(this); };
    render(<UsersPage />);
    const dialog = await openEditor('root');
    await userEvent.type(within(dialog).getByLabelText('Nueva contraseña'), 'nueva-1234');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Guardar cambios' }));
    const alert = within(dialog).getByRole('alert');
    expect(scrolled).toHaveBeenCalledWith(alert);
  });

  it('restablecer la de otra persona no pide la tuya', async () => {
    render(<UsersPage />);
    const dialog = await openEditor('ana');
    await userEvent.type(within(dialog).getByLabelText('Nueva contraseña'), 'restablecida');
    expect(within(dialog).queryByLabelText('Contraseña actual')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Guardar cambios' }));
    expect(usersApi.update).toHaveBeenCalledWith(2, { name: 'Ana', password: 'restablecida' });
  });
});
