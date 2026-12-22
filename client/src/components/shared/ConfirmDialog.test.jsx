import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from './ConfirmDialog';

function Page({ onConfirm = () => {} }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Archivar</button>
      <ConfirmDialog open={open} title="Archivar bot" message="Se conserva su historial" confirmLabel="Sí, archivar"
        onConfirm={onConfirm} onCancel={() => setOpen(false)} />
    </>
  );
}

describe('ConfirmDialog', () => {
  it('lleva el foco a Cancelar, lo retiene y lo devuelve al cerrar con Escape', async () => {
    const onConfirm = vi.fn();
    render(<Page onConfirm={onConfirm} />);
    const trigger = screen.getByRole('button', { name: 'Archivar' });
    await userEvent.click(trigger);

    const cancel = screen.getByRole('button', { name: 'Cancelar' });
    const confirm = screen.getByRole('button', { name: 'Sí, archivar' });
    expect(document.activeElement).toBe(cancel);
    await userEvent.tab();
    expect(document.activeElement).toBe(confirm);
    await userEvent.tab();
    expect(document.activeElement).toBe(cancel);
    await userEvent.tab({ shift: true });
    expect(document.activeElement).toBe(confirm);

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('con askPassword no se confirma sin la contraseña y la pasa a onConfirm', async () => {
    const onConfirm = vi.fn();
    render(<ConfirmDialog open title="Activar bot" message="Dinero real" confirmLabel="Operar" askPassword onConfirm={onConfirm} onCancel={vi.fn()} />);
    const field = screen.getByLabelText('Tu contraseña');
    expect(field.type).toBe('password');
    expect(document.activeElement).toBe(field);
    const go = screen.getByRole('button', { name: 'Operar' });
    expect(go.disabled).toBe(true);
    await userEvent.type(field, 'secreta{Enter}');
    expect(onConfirm).toHaveBeenCalledWith('secreta');
  });
});
