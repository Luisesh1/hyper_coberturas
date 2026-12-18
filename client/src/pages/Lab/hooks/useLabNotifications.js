import { useEffect } from 'react';
import { useTradingContext } from '../../../context/TradingContext';

/** Avisa en cualquier pantalla de que una prueba ha terminado o ha fallado. */
export function useLabNotifications() {
  const { addWsListener, addNotification } = useTradingContext();
  useEffect(() => addWsListener?.((message) => {
    if (message.type !== 'lab_event' || message.event !== 'updated') return;
    const { id, status } = message.experiment || {};
    if (status === 'completed') addNotification('success', `Prueba ${id} terminada\nYa puedes ver el resultado en el Laboratorio.`, 6000);
    if (status === 'failed') addNotification('error', `La prueba ${id} ha fallado\nEn el Laboratorio está el motivo.`, 8000);
  }), [addWsListener, addNotification]);
}
