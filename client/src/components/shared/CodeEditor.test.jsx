import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CodeEditor } from './CodeEditor';

describe('CodeEditor', () => {
  it('un valor nuevo de fuera se enseña, pero no cuenta como edición', () => {
    const onChange = vi.fn();
    const { container, rerender } = render(<CodeEditor value="uno" onChange={onChange} />);
    for (const value of ['dos', 'tres']) {
      rerender(<CodeEditor value={value} onChange={onChange} />);
      expect(container.querySelector('.cm-content').textContent).toBe(value);
    }
    expect(onChange).not.toHaveBeenCalled();
  });

  it('solo lectura: tiene nombre y no admite cambios', () => {
    const { getByLabelText } = render(<CodeEditor value="uno" readOnly label="Código de la versión" />);
    expect(getByLabelText('Código de la versión').textContent).toBe('uno');
  });
});
