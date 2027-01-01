import { useCallback, useEffect, useState } from 'react';

type DbStatus = { ok:boolean; connected?:boolean; provider?:string; database?:string; postgresVersion?:string; missingTables?:string[]; error?:string };
type User = { id:string; email:string };
type Product = { id:string; sku?:string; barcode?:string; name:string; category_name?:string; price?:string|number; selling_price?:string|number; stock_qty?:string|number; track_stock?:boolean };
type Table = { id:string; code:string; name:string; zone:string; seats:number; status:string; activeOrderId:string|null };
type Panel = 'retail'|'restaurant';

async function api<T>(url:string, init?:RequestInit):Promise<T> {
  const response = await fetch(url,{ credentials:'same-origin', headers:{'Content-Type':'application/json',...(init?.headers??{})},...init });
  const body = await response.json().catch(()=>({}));
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body as T;
}

export default function App() {
  const [status,setStatus] = useState<DbStatus|null>(null);
  const [checking,setChecking] = useState(true);
  const [lastChecked,setLastChecked] = useState('');
  const [user,setUser] = useState<User|null>(null);
  const [authChecking,setAuthChecking] = useState(true);
  const [panel,setPanel] = useState<Panel>('retail');
  const [products,setProducts] = useState<Product[]>([]);
  const [tables,setTables] = useState<Table[]>([]);
  const [search,setSearch] = useState('');
  const [loading,setLoading] = useState(false);
  const [message,setMessage] = useState('');

  const checkDatabase = useCallback(async () => {
    setChecking(true);
    try { setStatus(await api<DbStatus>('/api/health/db')); }
    catch { setStatus({ok:false,error:'Backend API is not reachable.'}); }
    finally { setLastChecked(new Date().toLocaleTimeString()); setChecking(false); }
  },[]);

  const checkSession = useCallback(async () => {
    setAuthChecking(true);
    try { const result=await api<{authenticated:boolean;user:User}>('/api/auth/me'); setUser(result.user); }
    catch { setUser(null); }
    finally { setAuthChecking(false); }
  },[]);

  const loadWorkspace = useCallback(async () => {
    if (!user) return;
    setLoading(true); setMessage('');
    try {
      if(panel==='retail') {
        const result=await api<{products:Product[]}>(`/api/retail/products?limit=100&search=${encodeURIComponent(search)}`);
        setProducts(result.products);
      } else {
        const result=await api<{tables:Table[]}>(`/api/restaurant/tables`);
        setTables(result.tables);
      }
    } catch(error) { setMessage(error instanceof Error?error.message:'Unable to load workspace.'); }
    finally { setLoading(false); }
  },[user,panel,search]);

  useEffect(()=>{void checkDatabase();void checkSession();},[checkDatabase,checkSession]);
  useEffect(()=>{if(user) void loadWorkspace();},[user,panel,loadWorkspace]);

  return <main className="shell">
    <header className="topbar">
      <div className="brand-mark">N</div>
      <div><strong>POS Neon ERP</strong><small>Dual Retail · Restaurant Platform</small></div>
      <span className="environment">NEON EDITION</span>
      <div className="session-area">{authChecking?'Checking sign-in…':user?<><span>{user.email}</span><button className="quiet-button" onClick={async()=>{await api('/api/auth/logout',{method:'POST'}).catch(()=>undefined);setUser(null);}}>Sign out</button></>:<a className="login-button" href="/api/auth/google/start">Continue with Google</a>}</div>
    </header>

    <section className="hero">
      <p className="eyebrow">APPLICATION CONTROL CENTER</p>
      <h1>One platform.<br/><span>Two business modes.</span></h1>
      <p className="intro">Retail and restaurant operations, backed by Neon PostgreSQL.</p>
    </section>

    <section className="connection-card">
      <div className="connection-heading"><div><p className="eyebrow">DATABASE CONNECTION</p><h2>Neon PostgreSQL</h2></div>
        <span className={status?.ok?'status good':'status bad'}>{checking?'CHECKING':status?.connected?status.ok?'CONNECTED · SCHEMA READY':'CONNECTED · SETUP NEEDED':'NOT CONNECTED'}</span>
      </div>
      <p className="connection-copy">{checking?'Checking the server connection…':status?.connected&&status.ok?'Neon is connected and the required Retail + Restaurant tables are present.':status?.connected&&status.missingTables?.length?`Neon is connected, but schema setup is incomplete: ${status.missingTables.join(', ')}.`:status?.error??'Database connection unavailable.'}</p>
      {status?.ok&&<div className="db-details"><span>Database<strong>{status.database}</strong></span><span>PostgreSQL<strong>{status.postgresVersion?.split(' ')[0]}</strong></span><span>Provider<strong>Neon</strong></span></div>}
      <div className="connection-footer"><small>{lastChecked?`Last checked ${lastChecked}`:'Not checked yet'}</small><button onClick={()=>void checkDatabase()} disabled={checking}>{checking?'Checking…':'Check connection'}</button></div>
    </section>

    <section className="modules">
      <div className="section-title"><p className="eyebrow">WORKSPACE MODULES</p><h2>Business operations</h2></div>
      <div className="module-grid">
        <button className={panel==='retail'?'module-card selected':'module-card'} onClick={()=>setPanel('retail')}><div className="module-icon retail">R</div><h3>Retail POS</h3><p>Products, checkout, inventory and FIFO costing.</p><span>Open retail workspace</span></button>
        <button className={panel==='restaurant'?'module-card selected':'module-card'} onClick={()=>setPanel('restaurant')}><div className="module-icon restaurant">餐</div><h3>Restaurant POS</h3><p>Tables, dine-in orders, kitchen display and recipes.</p><span>Open restaurant workspace</span></button>
      </div>
    </section>

    <section className="workspace">
      <div className="workspace-heading"><div><p className="eyebrow">{panel==='retail'?'RETAIL WORKSPACE':'RESTAURANT WORKSPACE'}</p><h2>{panel==='retail'?'Product catalogue':'Restaurant tables'}</h2></div>
        {panel==='retail'&&<input aria-label="Search products" placeholder="Search name, SKU or barcode" value={search} onChange={event=>setSearch(event.target.value)}/>}
      </div>
      {!user?<p className="workspace-empty">Sign in with Google to access an approved tenant workspace. Verified identity alone does not grant tenant access.</p>
      :loading?<p className="workspace-empty">Loading secure tenant data…</p>
      :message?<p className="workspace-error">{message}</p>
      :panel==='retail'?<div className="data-list">{products.length?products.map(product=><article className="data-row" key={product.id}><div><strong>{product.name}</strong><small>{product.sku??product.barcode??product.category_name??'Product'}</small></div><strong>{Number(product.selling_price??product.price??0).toLocaleString()} MMK</strong></article>):<p className="workspace-empty">No active products found for this tenant.</p>}</div>
      :<div className="table-grid">{tables.length?tables.map(table=><article className="table-tile" key={table.id}><strong>{table.name||table.code}</strong><small>{table.zone} · {table.seats} seats</small><span className={`table-status ${table.status}`}>{table.status}</span></article>):<p className="workspace-empty">No active restaurant tables found for this tenant.</p>}</div>}
    </section>
    <footer>Independent Neon edition · Original Firebase application remains separate</footer>
  </main>;
}
