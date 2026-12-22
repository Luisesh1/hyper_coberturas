import { useCallback, useEffect, useRef, useState } from 'react';
import { agentAccessApi } from '../../../services/api';
import { useConfirmAction } from '../../../hooks/useConfirmAction';
import { ConfirmDialog } from '../../../components/shared/ConfirmDialog';
import { Notice } from '../../../components/shared/Notice';
import { Spinner } from '../../../components/shared/Spinner';
import { formatAbsolute, formatDate, formatRelative } from '../../../utils/formatters';
import { formatApiError } from '../../../utils/errorFormatter';
import styles from './AgentAccessSection.module.css';

const SCOPE_LABELS = { read: 'Ver', research: 'Investigar', propose: 'Proponer pasar a real' };
const SERVER_NAME = 'hypercover';

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * El sitio al que vuelve el acceso. En el propio equipo (Claude Code y otras de
 * terminal o escritorio) cada conexión abre un puerto distinto: todas son el mismo sitio.
 */
function siteOf(redirectHost) {
  let hostname = redirectHost;
  // Sin URL.canParse: no existe en iOS 16.
  try { ({ hostname } = new URL(`http://${redirectHost}`)); } catch { /* se queda como llegó */ }
  return LOCAL_HOSTS.has(hostname)
    ? { key: 'local', label: 'En este equipo', mention: 'este equipo' }
    : { key: redirectHost, label: redirectHost, mention: redirectHost };
}

/**
 * Juntas, las del mismo nombre y el mismo sitio de vuelta. El nombre lo elige la
 * aplicación: otra que se llame igual pero responda a otro sitio va aparte, y avisada.
 */
function groupByApp(grants) {
  const groups = new Map();
  for (const grant of grants) {
    const site = siteOf(grant.redirectHost);
    const key = JSON.stringify([grant.clientName, site.key]);
    if (!groups.has(key)) groups.set(key, { name: grant.clientName, site, items: [] });
    groups.get(key).items.push(grant);
  }
  const list = [...groups.values()];
  return list.map((group) => ({
    ...group,
    otherSites: list.filter(({ name, site }) => name === group.name && site.key !== group.site.key).map(({ site }) => site.mention),
  }));
}

/** Copia `text` y dice si lo ha conseguido; sin portapapeles, deja el texto seleccionado. */
function CopyButton({ text, label, fieldRef }) {
  const [said, setSaid] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setSaid(label === 'Copiar dirección' ? 'Dirección copiada' : 'Orden copiada');
    } catch {
      fieldRef?.current?.select();
      setSaid('No se pudo copiar: está seleccionada, cópiala a mano');
    }
  };
  return (
    <>
      <button type="button" className={`btn btn-secondary ${styles.button}`} onClick={copy} aria-label={label}>Copiar</button>
      <span className={styles.said} role="status">{said}</span>
    </>
  );
}

function Instructions({ url }) {
  const command = `claude mcp add --transport http ${SERVER_NAME} ${url}`;
  return (
    <div className={styles.guides}>
      <details className={styles.guide}>
        <summary>ChatGPT</summary>
        <ol>
          <li>En el ordenador, abre chatgpt.com y entra en <b>Plugins</b>. Desde el móvil no se puede.</li>
          <li>Pulsa <b>+</b> y elige <b>Add custom MCP server</b>.</li>
          <li>Ponle un nombre, pega la dirección en <b>Connection</b> y elige <b>OAuth</b> como forma de entrar.</li>
          <li>Marca <b>I understand and want to continue</b> y pulsa <b>Create as a plugin</b>.</li>
          <li>Se abrirá esta web para que digas qué puede hacer.</li>
        </ol>
        <p className={styles.small}>En cuentas de empresa puede que solo quien la administra pueda añadirlo.</p>
      </details>
      <details className={styles.guide}>
        <summary>Claude</summary>
        <ol>
          <li>Abre claude.ai y ve a <b>Customize › Connectors</b>.</li>
          <li>Pulsa <b>+ Add</b> y elige <b>Add custom connector</b>.</li>
          <li>Pega la dirección y pulsa <b>Continue</b>. En <b>Sign-in method</b> deja <b>OAuth</b>.</li>
          <li>Pulsa <b>Add</b> y después <b>Connect</b>: se abrirá esta web para que digas qué puede hacer.</li>
        </ol>
        <p className={styles.small}>Una vez añadido, también funciona en la aplicación del móvil. En planes Team o Enterprise lo añade quien administra la cuenta.</p>
      </details>
      <details className={styles.guide}>
        <summary>Claude Code</summary>
        <ol>
          <li>
            En la terminal, ejecuta:
            <code className={styles.command}>{command}</code>
            <span className={styles.copyRow}><CopyButton text={command} label="Copiar orden" /></span>
          </li>
          <li>Dentro de Claude Code escribe <code>/mcp</code>, elige <b>{SERVER_NAME}</b> y sigue los pasos en el navegador.</li>
        </ol>
      </details>
    </div>
  );
}

function Connection({ grant, name, shared, onRevoke }) {
  const used = grant.lastUsedAt ? `Último uso: ${formatRelative(grant.lastUsedAt)}` : 'Sin usar todavía';
  return (
    <li className={styles.connection}>
      <div className={styles.facts}>
        <div className={styles.tags}>
          {grant.scopes.map((scope) => <span key={scope} className={styles.tag}>{SCOPE_LABELS[scope] ?? scope}</span>)}
        </div>
        <span className={styles.small}>
          Conectada el {formatDate(grant.createdAt)}
        </span>
        <span className={styles.small} title={grant.lastUsedAt ? formatAbsolute(grant.lastUsedAt) : undefined}>{used}</span>
      </div>
      <button
        type="button"
        className={`btn btn-secondary ${styles.button} ${styles.danger}`}
        onClick={() => onRevoke(grant, name)}
        aria-label={shared ? `Desconectar ${name}, conectada el ${formatDate(grant.createdAt)}` : `Desconectar ${name}`}
      >
        Desconectar
      </button>
    </li>
  );
}

/** Ajustes › Acceso de agentes: cómo conectar ChatGPT, Claude o Claude Code, y quién está conectado. */
export function AgentAccessSection({ onStatusChange }) {
  const [state, setState] = useState({ loading: true });
  const [attempt, setAttempt] = useState(0);
  const [revokeError, setRevokeError] = useState('');
  const { dialog, confirm } = useConfirmAction();
  const urlRef = useRef(null);

  const load = useCallback(async (signal) => {
    try {
      const [status, grants] = await Promise.all([agentAccessApi.status(), agentAccessApi.grants()]);
      if (signal?.aborted) return;
      setState({ status, grants });
      onStatusChange?.({ enabled: status.enabled, connected: grants.length });
    } catch (err) {
      if (!signal?.aborted) setState({ error: `No se pudieron cargar los accesos. ${formatApiError(err, 'Vuelve a intentarlo.')}` });
    }
  }, [onStatusChange]);

  useEffect(() => {
    const controller = new AbortController();
    setState({ loading: true });
    load(controller.signal);
    return () => controller.abort();
  }, [load, attempt]);

  const revoke = useCallback(async (grant, name) => {
    setRevokeError('');
    const ok = await confirm({
      title: 'Desconectar aplicación',
      message: `«${name}» dejará de poder entrar ahora mismo. Para volver a usarla tendrás que conectarla otra vez desde la propia aplicación.`,
      confirmLabel: 'Desconectar',
    });
    if (!ok) return;
    try {
      await agentAccessApi.revoke(grant.id);
      await load();
    } catch (err) {
      setRevokeError(`No se pudo desconectar. ${formatApiError(err, 'Vuelve a intentarlo.')}`);
    }
  }, [confirm, load]);

  const { status, grants, error, loading } = state;
  const groups = grants ? groupByApp(grants) : [];

  return (
    <section className={styles.section} aria-labelledby="agent-access-title">
      <header className={styles.header}>
        <h2 id="agent-access-title" className={styles.title}>Acceso de agentes</h2>
        <p className={styles.sub}>
          Un asistente de IA como ChatGPT, Claude o Claude Code puede ver tus estrategias, guardar versiones nuevas y
          probarlas. Nunca puede mover dinero, activar bots, cambiar límites ni ver tus claves.
        </p>
      </header>

      {loading && <p className={styles.status} role="status"><Spinner /> Cargando…</p>}
      {error && (
        <Notice
          tone="error"
          role="alert"
          actions={<button type="button" className={`btn btn-secondary ${styles.button}`} onClick={() => setAttempt((n) => n + 1)}>Reintentar</button>}
        >
          {error}
        </Notice>
      )}

      {status && (
        <div className={styles.card}>
          <h3 className={styles.cardTitle}>Conectar una aplicación</h3>
          {status.enabled ? (
            <>
              <label className={styles.label} htmlFor="agent-access-url">Dirección para conectar</label>
              <div className={styles.urlRow}>
                <input
                  id="agent-access-url"
                  ref={urlRef}
                  className={styles.url}
                  value={status.url}
                  readOnly
                  onFocus={(e) => e.target.select()}
                />
                <CopyButton text={status.url} label="Copiar dirección" fieldRef={urlRef} />
              </div>
              <p className={styles.small}>Pégala en la aplicación y sigue sus pasos. Al conectar, esta web te preguntará qué puede hacer.</p>
              <Instructions url={status.url} />
            </>
          ) : (
            <Notice tone="warn">
              El acceso de agentes no está activado en este servidor, así que todavía no hay dirección para conectar.
              Quien lo administra tiene que configurarlo.
            </Notice>
          )}
        </div>
      )}

      {grants && (
        <div className={styles.card}>
          <h3 className={styles.cardTitle}>Aplicaciones conectadas</h3>
          {revokeError && <Notice tone="error" role="alert">{revokeError}</Notice>}
          {groups.length === 0 ? (
            <p className={styles.empty}>Ninguna aplicación conectada</p>
          ) : (
            <>
              <p className={styles.small}>El nombre lo pone cada aplicación; HyperCover no lo ha comprobado.</p>
              {groups.map(({ name, site, items, otherSites }, index) => (
                <div key={`${name} ${site.key}`} role="group" aria-labelledby={`agent-app-${index} agent-host-${index}`} className={styles.app}>
                  <div className={styles.appHead}>
                    <bdi id={`agent-app-${index}`} className={styles.appName}>{name}</bdi>
                    <span id={`agent-host-${index}`} className={styles.host}>{site.label}</span>
                    {items.length > 1 && <span className={styles.count}>{items.length} conexiones</span>}
                  </div>
                  {otherSites.length > 0 && (
                    <Notice tone="warn">
                      Hay otra aplicación llamada «<bdi>{name}</bdi>» que responde a {otherSites.join(', ')}. Desconecta la que no reconozcas.
                    </Notice>
                  )}
                  <ul className={styles.connections}>
                    {items.map((grant) => (
                      <Connection key={grant.id} grant={grant} name={name} shared={items.length > 1} onRevoke={revoke} />
                    ))}
                  </ul>
                </div>
              ))}
            </>
          )}
          <p className={styles.small}>Si cambias la contraseña, se desconectan todas las aplicaciones.</p>
        </div>
      )}

      {dialog.open && (
        <ConfirmDialog
          open
          title={dialog.title}
          message={dialog.message}
          confirmLabel={dialog.confirmLabel}
          variant={dialog.variant}
          onConfirm={dialog.onConfirm}
          onCancel={dialog.onCancel}
        />
      )}
    </section>
  );
}
