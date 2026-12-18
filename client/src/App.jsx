import { useState, useEffect, lazy, Suspense } from 'react';
import { useNavigate, useLocation, Navigate, Routes, Route } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { TradingProvider } from './context/TradingContext';
import { PricePanel } from './components/PricePanel/PricePanel';
import { TradingPanel } from './components/TradingPanel/TradingPanel';
import { HedgePanel } from './components/HedgePanel/HedgePanel';
import { Notifications } from './components/Layout/Notifications';
import { ThemeToggle } from './components/Layout/ThemeToggle';
import { ConfirmDialog } from './components/shared/ConfirmDialog';
import { ErrorBoundary } from './components/shared/ErrorBoundary';
import { useConfirmAction } from './hooks/useConfirmAction';
import { hasUnsaved } from './lib/unsavedCopies';
import { useTradingContext } from './context/TradingContext';
import LoginPage from './pages/LoginPage';
import { BacktestingRedirect, BotsRedirect, StrategiesRedirect } from './pages/Lab/LegacyRedirects';
import { useLabNotifications } from './pages/Lab/hooks/useLabNotifications';
import UpdateToast from './pwa/UpdateToast';
import styles from './App.module.css';

// Code splitting por ruta: cada página pesada se convierte en un chunk
// separado que sólo se descarga cuando el usuario navega a esa vista.
// TradingPanel/HedgePanel se mantienen eager porque son la ruta por
// defecto (/trade) y evitamos un flash de fallback en el login→home.
const SettingsPage         = lazy(() => import('./pages/Settings/SettingsPage'));
const UsersPage            = lazy(() => import('./pages/Users/UsersPage'));
const UniswapPoolsPage     = lazy(() => import('./pages/UniswapPools/UniswapPoolsPage'));
const LpOrchestratorPage   = lazy(() => import('./pages/LpOrchestrator/LpOrchestratorPage'));
const MetricasPage         = lazy(() => import('./pages/Metricas/MetricasPage'));
const LabPage              = lazy(() => import('./pages/Lab/LabPage'));
const HidenActionsPage     = lazy(() => import('./pages/HidenActions/HidenActionsPage'));
const TradingViewPage      = lazy(() => import('./pages/TradingView/TradingViewPage'));
const MultiTimeframePage   = lazy(() => import('./pages/TradingView/multi/MultiTimeframePage'));
const AlertsPage           = lazy(() => import('./pages/Alerts/AlertsPage'));
const SmartContractsPage   = lazy(() => import('./pages/SmartContracts/SmartContractsPage'));
const OptionsPage          = lazy(() => import('./pages/Options/OptionsPage'));
const WalletLayout         = lazy(() => import('./wallet/WalletLayout'));
const GtcDiagnosticPage    = lazy(() => import('./pages/Options/GtcDiagnosticPage'));

const AgentConsentPage     = lazy(() => import('./pages/AgentConsentPage'));

// DevLogPanel: solo se carga (y aparece) en dev. Vite remueve el chunk
// completo en build de producción gracias al guard `import.meta.env.DEV`.
const DevLogPanel = import.meta.env.DEV
  ? lazy(() => import('./dev/DevLogPanel'))
  : null;
const IS_DEV = import.meta.env.DEV;

const BASE_NAV = [
  { id: 'manual',   path: '/trade',      label: '💹 Trading Manual', activeClass: 'modeBtnActive',  title: 'Trading' },
  { id: 'hedge',    path: '/coberturas', label: '🛡️ Coberturas',     activeClass: 'modeHedgeActive', title: 'Coberturas' },
  { id: 'lab', path: '/laboratorio', label: '🧪 Laboratorio', activeClass: 'modeBtnActive', title: 'Laboratorio' },
  { id: 'alerts', path: '/alertas', label: '🔔 Alertas', activeClass: 'modeBtnActive', title: 'Alertas' },
  { id: 'uniswap',  path: '/uniswap-pools', label: '🦄 Uniswap Pools', activeClass: 'modeBtnActive', title: 'Uniswap Pools' },
  { id: 'lp-orchestrator', path: '/lp-orchestrator', label: '🎛 Orquestador LP', activeClass: 'modeBtnActive', title: 'Orquestador LP' },
  { id: 'smart-contracts', path: '/contratos', label: '◈ Contratos', activeClass: 'modeBtnActive', title: 'Contratos' },
  { id: 'metricas', path: '/metricas', label: '📊 Metricas', activeClass: 'modeBtnActive', title: 'Metricas' },
  { id: 'trading-view', path: '/trading-view', label: '📈 Trading View', activeClass: 'modeBtnActive', title: 'Trading View' },
  { id: 'options', path: '/opciones', label: '🎯 Opciones', activeClass: 'modeBtnActive', title: 'Opciones' },
  { id: 'settings', path: '/config',     label: '⚙ Config',       activeClass: 'modeBtnActive',  title: 'Configuración' },
];

const FULLSCREEN_ROUTES = new Set(['/trading-view', '/trading-view/multi']);
// Rutas a todo el ancho (sin el panel de precios lateral) pero con el
// padding y el scroll normales del contenido.
const WIDE_ROUTES = new Set(['/opciones', '/laboratorio', '/config']);
const sectionOf = (pathname) => (pathname.startsWith('/laboratorio/') ? '/laboratorio' : pathname);

const SUPER_NAV = [
  { id: 'users', path: '/usuarios', label: '👥 Usuarios', activeClass: 'modeBtnActive', title: 'Usuarios' },
];

function AppContent() {
  const { user, isSuperuser, logout } = useAuth();
  const [selectedAsset, setSelectedAsset] = useState('BTC');
  const [menuOpen, setMenuOpen] = useState(false);
  const { isConnected, isPriceStale } = useTradingContext();
  useLabNotifications();
  const navigate = useNavigate();
  const location = useLocation();

  const { dialog, confirm } = useConfirmAction();
  const askLogout = async () => {
    if (hasUnsaved() && !(await confirm({
      title: 'Hay cambios sin guardar',
      message: 'Si cierras la sesión ahora, no se guardan. Este navegador intentará conservar una copia para ofrecértela cuando vuelvas a entrar.',
      confirmLabel: 'Cerrar sesión',
    }))) return;
    logout();
  };

  const navItems = isSuperuser ? [...BASE_NAV, ...SUPER_NAV] : BASE_NAV;
  // Rutas que quieren solo el navbar + su contenido edge-to-edge (sin sidebar,
  // sin padding del main). Ej: TradingView a pantalla completa.
  const isFullscreen = FULLSCREEN_ROUTES.has(location.pathname);
  const isWide = WIDE_ROUTES.has(sectionOf(location.pathname));

  const goTo = (path) => {
    navigate(path);
    setMenuOpen(false);
  };

  const isActive = (path) => sectionOf(location.pathname) === path || (path === '/trade' && location.pathname === '/');

  // Dynamic page title
  useEffect(() => {
    const allNav = [...BASE_NAV, ...SUPER_NAV];
    const current = allNav.find(n => isActive(n.path));
    document.title = current ? `${current.title} | HLBot` : 'HLBot';
  }, [location.pathname]);

  return (
    <div className={`${styles.app} ${isFullscreen ? styles.appFullscreen : ''}`}>

      {menuOpen && (
        <div className={styles.offCanvasOverlay} onClick={() => setMenuOpen(false)} aria-hidden="true" />
      )}

      <nav className={`${styles.offCanvas} ${menuOpen ? styles.offCanvasOpen : ''}`}>
        <div className={styles.offCanvasHeader}>
          <span className={styles.logoIcon}>◈</span>
          <span className={styles.logoText}>HyperCover</span>
          <button className={styles.closeBtn} onClick={() => setMenuOpen(false)} aria-label="Cerrar menú">✕</button>
        </div>

        <div className={styles.offCanvasNav}>
          {navItems.map(({ path, label, activeClass }) => (
            <button
              key={path}
              className={`${styles.offCanvasBtn} ${isActive(path) ? styles[activeClass] : ''}`}
              onClick={() => goTo(path)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className={styles.offCanvasFooter}>
          <StatusBadge isConnected={isConnected} isPriceStale={isPriceStale} />
          <span className={styles.version}>MVP v1.0</span>
        </div>
      </nav>

      <header className={styles.header}>
        <button className={styles.hamburger} onClick={() => setMenuOpen(true)} aria-label="Abrir menú">
          <span /><span /><span />
        </button>

        <div className={styles.logo}>
          <span className={styles.logoIcon}>◈</span>
          <div className={styles.logoStack}>
            <span className={styles.logoText}>HyperCover</span>
            {IS_DEV && (
              <span className={styles.devWatermark} title="Modo de logs intensivos activo (NODE_ENV=development). Errores y warnings del server + cliente se capturan en tiempo real.">
                ⚙ DEV LOGS ACTIVE
              </span>
            )}
          </div>
        </div>

        <nav className={styles.modeNav}>
          {navItems.map(({ path, label, activeClass }) => (
            <button
              key={path}
              className={`${styles.modeBtn} ${isActive(path) ? styles[activeClass] : ''}`}
              onClick={() => goTo(path)}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className={styles.headerRight}>
          <StatusBadge isConnected={isConnected} isPriceStale={isPriceStale} />
          <ThemeToggle />
          <span className={styles.userBadge} title={`Rol: ${user?.role}`}>
            {user?.name || user?.username}
            {isSuperuser && <span className={styles.roleBadge}>SU</span>}
          </span>
          <button className={styles.logoutBtn} onClick={askLogout} title="Cerrar sesión">↩</button>
          <span className={styles.version}>v1.0</span>
        </div>
      </header>

      <main className={`${styles.main} ${isFullscreen ? styles.mainFullscreen : ''} ${isWide ? styles.mainWide : ''}`}>
        {!isFullscreen && !isWide && (
          <aside className={styles.sidebar}>
            <PricePanel selectedAsset={selectedAsset} onSelectAsset={setSelectedAsset} />
          </aside>
        )}

        <section className={`${styles.content} ${isFullscreen ? styles.contentFullscreen : ''}`}>
          <ErrorBoundary>
            <Suspense fallback={<div style={{ padding: 24, color: 'var(--text-tertiary)' }}>Cargando…</div>}>
              <Routes>
                <Route path="/"           element={<Navigate to="/trade" replace />} />
                <Route path="/trade"      element={<TradingPanel selectedAsset={selectedAsset} />} />
                <Route path="/coberturas" element={<HedgePanel selectedAsset={selectedAsset} />} />
                <Route path="/laboratorio/*" element={<LabPage selectedAsset={selectedAsset} />} />
                {/* Antes del Laboratorio: enlaces guardados y avisos antiguos. */}
                <Route path="/estrategias" element={<StrategiesRedirect />} />
                <Route path="/backtesting" element={<BacktestingRedirect />} />
                <Route path="/bots" element={<BotsRedirect />} />
                {/* Rutas que firman transacciones: el stack wallet se carga sólo aquí. */}
                <Route element={<WalletLayout />}>
                  <Route path="/uniswap-pools" element={<UniswapPoolsPage />} />
                  <Route path="/lp-orchestrator" element={<LpOrchestratorPage />} />
                  <Route path="/contratos" element={<SmartContractsPage />} />
                  <Route path="/hidenActions" element={<HidenActionsPage />} />
                </Route>
                <Route path="/metricas"   element={<MetricasPage />} />
                <Route path="/trading-view" element={<TradingViewPage />} />
                <Route path="/trading-view/multi" element={<MultiTimeframePage />} />
                <Route path="/alertas"     element={<AlertsPage />} />
                <Route path="/opciones"    element={<OptionsPage />} />
                {/* Diagnostico oculto para superuser: no se publica en la navegacion. */}
                {isSuperuser && <Route path="/opciones/diagnosticos" element={<GtcDiagnosticPage />} />}
                <Route path="/config"     element={<SettingsPage />} />
                {/* /hidenActions (oculta, recovery manual) vive en el grupo wallet. */}
                {isSuperuser && <Route path="/usuarios" element={<UsersPage />} />}
                <Route path="*"           element={<Navigate to="/trade" replace />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </section>
      </main>

      <Notifications />
      <ConfirmDialog {...dialog} />

      {IS_DEV && DevLogPanel && (
        <Suspense fallback={null}>
          <DevLogPanel />
        </Suspense>
      )}
    </div>
  );
}

function StatusBadge({ isConnected, isPriceStale }) {
  const cls = !isConnected ? styles.wsOff : isPriceStale ? styles.wsStale : styles.wsOn;
  const txt = !isConnected ? '○ Desconectado' : isPriceStale ? '⚠ Sin datos' : '● En vivo';
  return <span className={`${styles.wsStatus} ${cls}`}>{txt}</span>;
}

function AuthGate() {
  const { isAuthenticated } = useAuth();
  const { pathname } = useLocation();
  // Fuera del panel: esta página pide la sesión por su cuenta y no abre precios ni conexiones.
  if (pathname === '/autorizar-agente') {
    return (
      <Suspense fallback={<div style={{ padding: 24, color: 'var(--text-tertiary)' }}>Cargando…</div>}>
        <AgentConsentPage />
      </Suspense>
    );
  }
  if (!isAuthenticated) return <LoginPage />;
  return (
    <TradingProvider>
      <AppContent />
    </TradingProvider>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <AuthGate />
      <UpdateToast />
    </AuthProvider>
  );
}
