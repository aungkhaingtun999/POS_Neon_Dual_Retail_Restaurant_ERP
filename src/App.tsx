import { useEffect, useState } from 'react';

type DbStatus = {
  ok: boolean;
  connected?: boolean;
  provider?: string;
  database?: string;
  postgresVersion?: string;
  schemaReady?: boolean;
  missingTables?: string[];
  error?: string;
};

export default function App() {
  const [status, setStatus] = useState<DbStatus | null>(null);
  const [checking, setChecking] = useState(true);
  const [lastChecked, setLastChecked] = useState('');

  async function checkDatabase() {
    setChecking(true);
    try {
      const response = await fetch('/api/health/db', { cache: 'no-store' });
      const result = await response.json() as DbStatus;
      setStatus(result);
    } catch {
      setStatus({ ok: false, error: 'Backend API is not reachable.' });
    } finally {
      setLastChecked(new Date().toLocaleTimeString());
      setChecking(false);
    }
  }

  useEffect(() => { void checkDatabase(); }, []);

  return (
    <main className="shell">
      <header className="topbar">
        <div className="brand-mark">N</div>
        <div><strong>POS Neon ERP</strong><small>Dual Retail · Restaurant Platform</small></div>
        <span className="environment">NEON EDITION</span>
      </header>

      <section className="hero">
        <p className="eyebrow">APPLICATION CONTROL CENTER</p>
        <h1>One platform.<br /><span>Two business modes.</span></h1>
        <p className="intro">Retail and restaurant operations, backed by Neon PostgreSQL.</p>
      </section>

      <section className="connection-card">
        <div className="connection-heading">
          <div><p className="eyebrow">DATABASE CONNECTION</p><h2>Neon PostgreSQL</h2></div>
          <span className={status?.ok ? 'status good' : 'status bad'}>{checking ? 'CHECKING' : status?.connected ? status.ok ? 'CONNECTED · SCHEMA READY' : 'CONNECTED · SETUP NEEDED' : 'NOT CONNECTED'}</span>
        </div>
        <p className="connection-copy">{checking ? 'Checking the server connection…' : status?.connected && status.ok ? 'Neon is connected and the required Retail + Restaurant tables are present.' : status?.connected && status?.missingTables?.length ? `Neon is connected, but schema setup is incomplete: ${status.missingTables.join(', ')}.` : status?.error ?? 'Database connection unavailable.'}</p>
        {status?.ok && <div className="db-details"><span>Database<strong>{status.database}</strong></span><span>PostgreSQL<strong>{status.postgresVersion?.split(' ')[0]}</strong></span><span>Provider<strong>Neon</strong></span></div>}
        <div className="connection-footer"><small>{lastChecked ? `Last checked ${lastChecked}` : 'Not checked yet'}</small><button onClick={() => void checkDatabase()} disabled={checking}>{checking ? 'Checking…' : 'Check connection'}</button></div>
      </section>

      <section className="modules">
        <div className="section-title"><p className="eyebrow">WORKSPACE MODULES</p><h2>Business operations</h2></div>
        <div className="module-grid">
          <article className="module-card"><div className="module-icon retail">R</div><h3>Retail POS</h3><p>Products, barcode-ready catalog, checkout, inventory and FIFO costing.</p><span>Backend foundation added</span></article>
          <article className="module-card"><div className="module-icon restaurant">餐</div><h3>Restaurant POS</h3><p>Tables, dine-in orders, kitchen display, recipes and ingredient costing.</p><span>Backend foundation added</span></article>
        </div>
      </section>
      <footer>Independent Neon edition · Original Firebase application remains separate</footer>
    </main>
  );
}
