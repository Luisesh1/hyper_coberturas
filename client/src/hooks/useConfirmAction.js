import { useCallback, useState } from 'react';

export function useConfirmAction() {
  const [dialog, setDialog] = useState({ open: false });

  /** Resuelve true o false; con `askPassword`, la contraseña escrita o false. */
  const confirm = useCallback(({ title, message, confirmLabel = 'Confirmar', variant = 'danger', askPassword = false }) => {
    return new Promise((resolve) => {
      setDialog({
        open: true,
        title,
        message,
        confirmLabel,
        variant,
        askPassword,
        onConfirm: (password) => { setDialog({ open: false }); resolve(askPassword ? password : true); },
        onCancel: () => { setDialog({ open: false }); resolve(false); },
      });
    });
  }, []);

  return { dialog, confirm };
}
