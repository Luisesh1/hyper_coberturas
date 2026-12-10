import { useState, useEffect, useCallback } from 'react';
import { settingsApi } from '../../../services/api';
import { useTradingContext } from '../../../context/TradingContext';
import styles from './EtherscanSection.module.css';
import own from './DrpcSection.module.css';

export function DrpcSection({ onStatusChange }) {
  const { addNotification } = useTradingContext();
  const [apiKey, setApiKey] = useState('');
  const [hasApiKey, setHasApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [networks, setNetworks] = useState(null);

  const updateHasKey = useCallback((value) => {
    setHasApiKey(value);
    onStatusChange?.(value);
  }, [onStatusChange]);

  const runTest = useCallback(async ({ silent = false } = {}) => {
    setTesting(true);
    try {
      const result = await settingsApi.testDrpc();
      setNetworks(result.networks || []);
      if (!silent) {
        const okCount = (result.networks || []).filter((n) => n.supported).length;
        addNotification('success', `dRPC OK en ${okCount}/${(result.networks || []).length} redes`);
      }
    } catch (err) {
      if (!silent) addNotification('error', err.message);
    } finally {
      setTesting(false);
    }
  }, [addNotification]);

  useEffect(() => {
    settingsApi.getDrpc()
      .then((d) => {
        updateHasKey(d.hasApiKey || false);
        if (d.hasApiKey) runTest({ silent: true });
      })
      .catch(() => {});
  }, [updateHasKey, runTest]);

  async function handleSave(e) {
    e.preventDefault();
    if (!apiKey.trim()) {
      addNotification('error', 'La API key es obligatoria');
      return;
    }
    setSaving(true);
    try {
      await settingsApi.saveDrpc({ apiKey: apiKey.trim() });
      updateHasKey(true);
      setApiKey('');
      addNotification('success', 'API key de dRPC guardada: ya se usa en todas las redes soportadas');
      runTest({ silent: true });
    } catch (err) {
      addNotification('error', err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleRemove() {
    setSaving(true);
    try {
      await settingsApi.deleteDrpc();
      updateHasKey(false);
      setNetworks(null);
      addNotification('success', 'API key de dRPC eliminada');
    } catch (err) {
      addNotification('error', err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.section}>
      <div className={styles.header}>
        <h2 className={styles.title}>dRPC</h2>
        <p className={styles.subtitle}>
          Segundo proveedor RPC. Las peticiones se reparten entre Alchemy y dRPC; si uno se satura (429) o
          no soporta una red o un método, se pasa al otro al instante. Las redes que dRPC no soporte se
          detectan solas y no se le envían.
          <strong> Se guarda cifrada y no se devuelve al leer.</strong>
        </p>
      </div>

      <form className={styles.form} onSubmit={handleSave}>
        <div className={styles.field}>
          <label className={styles.label}>
            API Key {hasApiKey && <span className={styles.labelHint}>(dejar vacio para mantener la actual)</span>}
          </label>
          <input
            className={styles.input}
            type="password"
            placeholder={hasApiKey ? '••••••• (no cambia si esta vacio)' : 'Tu API key de dRPC'}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            autoComplete="off"
          />
        </div>

        <div className={styles.actions}>
          <button type="submit" className={styles.saveBtn} disabled={saving}>
            {saving ? 'Guardando...' : 'Guardar API key'}
          </button>
          <button type="button" className={styles.testBtn} disabled={!hasApiKey || testing} onClick={() => runTest()}>
            {testing ? 'Verificando...' : 'Verificar redes'}
          </button>
          {hasApiKey && (
            <button type="button" className={own.removeBtn} disabled={saving} onClick={handleRemove}>
              Quitar
            </button>
          )}
        </div>
      </form>

      {networks && (
        <div className={own.networks}>
          <p className={own.networksTitle}>Redes que dRPC atiende con esta key</p>
          {networks.map((n) => (
            <div key={n.network} className={own.row} title={n.error || ''}>
              <span>
                {n.label || n.network}
                {n.supported && <span className={own.meta}>{n.latencyMs} ms</span>}
              </span>
              <span className={`${own.badge} ${n.supported ? own.ok : own.off}`}>
                {n.supported ? 'Soportada' : 'No soportada'}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
