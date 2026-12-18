import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Link, RouterProvider, useNavigate } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from '../components/shared/ConfirmDialog';
import { useLeaveGuard } from './useLeaveGuard';

function Editor({ when, onLeave }) {
  const navigate = useNavigate();
  const guard = useLeaveGuard({
    when, message: 'Perderás lo escrito.', onLeave, isInside: (next) => next.pathname.startsWith('/dentro'),
  });
  return (
    <>
      <p>editor</p>
      <Link to="/fuera">salir</Link><Link to="/dentro/otra">pestaña</Link>
      <button type="button" onClick={() => guard.allow(() => navigate('/fuera'))}>guardado</button>
      <ConfirmDialog {...guard.dialog} />
    </>
  );
}

function setup(props) {
  const router = createMemoryRouter([
    { path: '/dentro/*', element: <Editor {...props} /> },
    { path: '*', element: <p>fuera</p> },
  ], { initialEntries: ['/antes', '/dentro/codigo'], initialIndex: 1 });
  render(<RouterProvider router={router} />);
  return router;
}

describe('useLeaveGuard', () => {
  it('con cambios pregunta, y «Seguir aquí» no sale', async () => {
    const onLeave = vi.fn();
    const router = setup({ when: true, onLeave });
    await userEvent.click(screen.getByText('salir'));
    expect(screen.getByText('Perderás lo escrito.')).toBeTruthy();
    await userEvent.click(screen.getByText('Seguir aquí'));
    expect(router.state.location.pathname).toBe('/dentro/codigo');
    expect(onLeave).not.toHaveBeenCalled();

    await userEvent.click(screen.getByText('salir'));
    await userEvent.click(screen.getByText('Descartar'));
    expect(router.state.location.pathname).toBe('/fuera');
    expect(onLeave).toHaveBeenCalledOnce();
  });

  it('también con el botón «atrás» del navegador', async () => {
    const router = setup({ when: true });
    await act(() => router.navigate(-1));
    expect(router.state.location.pathname).toBe('/dentro/codigo');
    expect(screen.getByRole('dialog')).toBeTruthy();
    await userEvent.click(screen.getByText('Descartar'));
    expect(router.state.location.pathname).toBe('/antes');
  });

  it('no pregunta sin cambios, dentro de la misma zona ni tras guardar', async () => {
    const router = setup({ when: true });
    await userEvent.click(screen.getByText('pestaña'));
    expect(router.state.location.pathname).toBe('/dentro/otra');
    await userEvent.click(screen.getByText('guardado'));
    expect(router.state.location.pathname).toBe('/fuera');
  });

  it('avisa al cerrar la pestaña solo si hay cambios', () => {
    setup({ when: true });
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
});
