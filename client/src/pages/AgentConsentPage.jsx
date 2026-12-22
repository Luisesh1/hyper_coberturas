import { useCallback, useEffect, useState } from 'react';
import { Notice } from '../components/shared/Notice';
import { Spinner } from '../components/shared/Spinner';
import { useAuth } from '../context/AuthContext';
import { agentConsentApi } from '../services/api';
import { formatApiError } from '../utils/errorFormatter';
import LoginPage from './LoginPage';
import styles from './AgentConsentPage.module.css';

/** Lo que jsdom no deja simular. */
export const browser = {
  isFramed: () => window.self !== window.top,
  leaveTo: (url) => window.location.assign(url),
};

const SCOPE_TEXT = {
  read: { title: 'Ver tus estrategias', detail: 'Su código, sus versiones, los resultados de las pruebas y el estado de tus bots.' },
  research: { title: 'Crear estrategias y versiones, y probarlas', detail: 'También puede anotar decisiones y cancelar pruebas, también las tuyas, e iniciar o detener sombras, con dinero simulado. No cambia tu borrador ni los bots en marcha.' },
  propose: { title: 'Proponer que una estrategia pase a real', detail: 'Solo deja una solicitud: tú eliges la cuenta y los valores, y la apruebas o la rechazas en esta web, con tu sesión. No puede crear ni activar un bot real.' },
};

/** Permiso a una aplicación externa. La petición viaja en la URL y no se toca. */
export default function AgentConsentPage() {
  const { isAuthenticated, user } = useAuth();

  useEffect(() => { document.title = 'Permitir acceso | HLBot'; }, []);

  if (browser.isFramed()) {
    return <Layout><Notice tone="error">Abre esta página en su propia ventana para decidir si das acceso.</Notice></Layout>;
  }
  // Al entrar, la URL es la misma: la petición sigue ahí.
  if (!isAuthenticated) return <LoginPage />;
  return <Consent key={user.id} />;
}

function Layout({ children }) {
  return (
    <main className={styles.page}>
      <div className={styles.card}>
        <div className={styles.logo}>
          <span className={styles.logoIcon} aria-hidden="true">◈</span>
          <span className={styles.logoText}>HyperCover</span>
        </div>
        {children}
      </div>
    </main>
  );
}

function Consent() {
  const { logout } = useAuth();
  const [request] = useState(() => Object.fromEntries(new URLSearchParams(window.location.search)));
  const [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState(null);
  const [error, setError] = useState('');
  const [deciding, setDeciding] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    setShown(null);
    setError('');
    agentConsentApi.preview(request, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setShown(data); })
      .catch((err) => { if (!controller.signal.aborted) setError(formatApiError(err, 'No se pudo cargar la petición')); });
    return () => controller.abort();
  }, [request, attempt]);

  const decide = useCallback(async (decision) => {
    setDeciding(decision);
    try {
      const { redirectTo } = await agentConsentApi.decide(request, shown.ticket, decision);
      browser.leaveTo(redirectTo);
    } catch (err) {
      setError(formatApiError(err, 'No se pudo enviar tu respuesta'));
      setShown(null);
      setDeciding(null);
    }
  }, [request, shown]);

  if (error) {
    return (
      <Layout>
        <h1 className={styles.title}>No se puede dar acceso</h1>
        <Notice tone="error" role="alert">{error}</Notice>
        <button type="button" className={`btn btn-secondary ${styles.button}`} onClick={() => setAttempt((n) => n + 1)}>Volver a cargar</button>
      </Layout>
    );
  }
  if (!shown) return <Layout><p className={styles.status} role="status"><Spinner /> Cargando la petición…</p></Layout>;
  if (deciding) return <Layout><p className={styles.status} role="status"><Spinner /> Volviendo a la aplicación…</p></Layout>;

  const { client, redirect, scopes, user } = shown;
  return (
    <Layout>
      <header className={styles.intro}>
        <h1 className={styles.title}>Una aplicación quiere acceder a tus estrategias</h1>
        <p className={styles.name}>«{client.name}»</p>
        <p className={styles.hint}>Este nombre lo ha puesto la propia aplicación; HyperCover no lo ha comprobado.</p>
      </header>

      <dl className={styles.facts}>
        <div>
          <dt>La respuesta se envía a</dt>
          <dd><strong>{redirect.host}</strong></dd>
        </div>
        <div>
          <dt>Tu cuenta</dt>
          <dd className={styles.account}>
            <span>{user.name} ({user.username})</span>
            <button type="button" className={styles.link} onClick={logout}>Usar otra cuenta</button>
          </dd>
        </div>
      </dl>

      {/* Phishing de consentimiento: un conector ajeno con un nombre que se parece. */}
      <Notice tone="warn">
        {redirect.isLocal
          ? 'La respuesta va a un programa de este equipo. Permítelo solo si acabas de iniciar tú esta conexión desde él.'
          : `La respuesta va a ${redirect.host}. Permítelo solo si acabas de iniciar tú esta conexión desde esa aplicación, no desde un enlace que te ha enviado otra persona.`}
      </Notice>

      <section aria-labelledby="consent-scopes">
        <h2 id="consent-scopes" className={styles.subtitle}>Podrá</h2>
        <ul className={styles.scopes}>
          {scopes.map((scope) => (
            <li key={scope}>
              <span className={styles.check} aria-hidden="true">✓</span>
              <div>
                <strong>{SCOPE_TEXT[scope]?.title ?? scope}</strong>
                {SCOPE_TEXT[scope] && <p>{SCOPE_TEXT[scope].detail}</p>}
              </div>
            </li>
          ))}
        </ul>
        <p className={styles.limits}>No puede mover dinero, activar bots ni ver tus claves.</p>
        <p className={styles.limits}>Seguirá conectada hasta que la desconectes en Ajustes › Acceso de agentes. También se desconecta si cambias la contraseña o si pasa 30 días sin usarse.</p>
      </section>

      <div className={styles.actions}>
        <button type="button" className={`btn btn-secondary ${styles.button}`} onClick={() => decide('deny')}>Rechazar</button>
        <button type="button" className={`btn btn-primary ${styles.button}`} onClick={() => decide('approve')}>Permitir acceso</button>
      </div>
    </Layout>
  );
}
