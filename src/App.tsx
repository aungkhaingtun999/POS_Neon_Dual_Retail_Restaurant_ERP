import { useCallback, useEffect, useState, type FormEvent } from 'react';

type DbStatus = { ok:boolean; connected?:boolean; provider?:string; database?:string; postgresVersion?:string; missingTables?:string[]; error?:string };
type User = { id:string; email:string };
type ProvisioningForm = { businessName:string; tenantOwnerEmail:string; businessType:'retail'|'restaurant'|'dual'; tier:'free'|'basic'|'pro'|'enterprise'; cycle:'monthly'|'annual'; unitPriceMinor:string; region:string };
type Product = { id:string; sku:string; barcode:string|null; name:string; itemType:string; unit:string; salePrice:string; costPrice:string; trackStock:boolean; isActive:boolean; categoryId:string|null };
type Table = { id:string; code:string; name:string; zone:string; seats:number; status:string; activeOrderId:string|null };
type Panel = 'retail'|'restaurant';
type Warehouse = {id:string;name:string;code:string;is_default:boolean};
type CartLine = {product:Product;quantity:number};
type KitchenItem = {order_id:string;order_no:string;order_type:string;item_id:string;product_name:string;qty:string|number;course:string;station:string;status:string};
type RestaurantOrderSummary = {id:string;orderNo:string;orderType:string;status:string;paidStatus:string;subtotal:string;discountAmount:string;serviceCharge:string;taxAmount:string;total:string;tableName:string|null;tableCode:string|null;invoiceNo:string|null;items:Array<{id:string;productName:string;qty:string;unitPrice:string;course:string;status:string}>};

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
  const [isPlatformOwner,setIsPlatformOwner] = useState(false);
  const [provisioningBusy,setProvisioningBusy] = useState(false);
  const [provisioningMessage,setProvisioningMessage] = useState('');
  const [provisioningForm,setProvisioningForm] = useState<ProvisioningForm>({businessName:'',tenantOwnerEmail:'',businessType:'dual',tier:'basic',cycle:'monthly',unitPriceMinor:'0',region:'MM-01'});
  const [authChecking,setAuthChecking] = useState(true);
  const [panel,setPanel] = useState<Panel>('retail');
  const [products,setProducts] = useState<Product[]>([]);
  const [tables,setTables] = useState<Table[]>([]);
  const [search,setSearch] = useState('');
  const [loading,setLoading] = useState(false);
  const [message,setMessage] = useState('');
  const [warehouses,setWarehouses] = useState<Warehouse[]>([]);
  const [warehouseId,setWarehouseId] = useState('');
  const [cart,setCart] = useState<CartLine[]>([]);
  const [checkoutBusy,setCheckoutBusy] = useState(false);
  const [kitchenItems,setKitchenItems] = useState<KitchenItem[]>([]);
  const [restaurantProducts,setRestaurantProducts] = useState<Product[]>([]);
  const [selectedTableId,setSelectedTableId] = useState('');
  const [restaurantProductId,setRestaurantProductId] = useState('');
  const [restaurantQty,setRestaurantQty] = useState(1);
  const [orderBusy,setOrderBusy] = useState(false);
  const [billOrderId,setBillOrderId] = useState('');
  const [billSummary,setBillSummary] = useState<RestaurantOrderSummary|null>(null);
  const [settlementBusy,setSettlementBusy] = useState(false);

  const checkDatabase = useCallback(async () => {
    setChecking(true);
    try { setStatus(await api<DbStatus>('/api/health/db')); }
    catch { setStatus({ok:false,error:'Backend API is not reachable.'}); }
    finally { setLastChecked(new Date().toLocaleTimeString()); setChecking(false); }
  },[]);

  const checkSession = useCallback(async () => {
    setAuthChecking(true);
    try { const result=await api<{authenticated:boolean;user:User;platformOwner?:boolean}>('/api/auth/me'); setUser(result.user); setIsPlatformOwner(result.platformOwner===true); }
    catch { setUser(null); setIsPlatformOwner(false); }
    finally { setAuthChecking(false); }
  },[]);

  const loadWorkspace = useCallback(async () => {
    if (!user || isPlatformOwner) return;
    setLoading(true); setMessage('');
    try {
      if(panel==='retail') {
        const result=await api<{products:Product[]}>(`/api/retail/products?limit=100&search=${encodeURIComponent(search)}`);
        setProducts(result.products);
        const stock=await api<{warehouses:Warehouse[]}>('/api/retail/warehouses');
        setWarehouses(stock.warehouses);
        setWarehouseId(current=>current||stock.warehouses.find(w=>w.is_default)?.id||stock.warehouses[0]?.id||'');
      } else {
        const [result,queue]=await Promise.all([api<{tables:Table[]}>('/api/restaurant/tables'),api<{items:KitchenItem[]}>('/api/restaurant/kitchen-queue')]);
        const [menu,stock]=await Promise.all([api<{products:Product[]}>('/api/restaurant/menu'),api<{warehouses:Warehouse[]}>('/api/retail/warehouses')]);
        setTables(result.tables);setKitchenItems(queue.items);setRestaurantProducts(menu.products);
        setWarehouses(stock.warehouses);
        setWarehouseId(current=>current||stock.warehouses.find(w=>w.is_default)?.id||stock.warehouses[0]?.id||'');
      }
    } catch(error) { setMessage(error instanceof Error?error.message:'Unable to load workspace.'); }
    finally { setLoading(false); }
  },[user,isPlatformOwner,panel,search]);



  async function reviewRestaurantBill(orderId:string) {
    setBillOrderId(orderId);setBillSummary(null);setMessage('');
    try {
      const result=await api<{order:RestaurantOrderSummary}>(`/api/restaurant/orders/${encodeURIComponent(orderId)}/summary`);
      setBillSummary(result.order);
    } catch(error) {setMessage(error instanceof Error?error.message:'Unable to load restaurant bill.');}
  }

  async function settleRestaurantBill() {
    if(!billSummary||!warehouseId) {setMessage('Select an active warehouse before settlement.');return;}
    if(billSummary.paidStatus==='paid') {setMessage('This restaurant order is already paid.');return;}
    setSettlementBusy(true);setMessage('');
    try {
      const result=await api<{invoiceNo:string;total:string;replayed:boolean}>(`/api/restaurant/orders/${encodeURIComponent(billSummary.id)}/settle`,{
        method:'POST',body:JSON.stringify({
          warehouseId,invoiceNo:`R-${Date.now()}`,currency:'MMK',
          payments:[{method:'cash',amount:Number(billSummary.total)}],
        }),
      });
      setMessage(`Restaurant settlement ${result.replayed?'confirmed':'completed'}: ${result.invoiceNo} · ${Number(result.total).toLocaleString()} MMK`);
      setBillSummary(null);setBillOrderId('');
      await loadWorkspace();
    } catch(error) {setMessage(error instanceof Error?error.message:'Restaurant settlement failed.');}
    finally {setSettlementBusy(false);}
  }

  async function createRestaurantOrderNow() {
    const product=restaurantProducts.find(item=>item.id===restaurantProductId);
    if(!product) {setMessage('Select an available menu product.');return;}
    setOrderBusy(true);setMessage('');
    try {
      const result=await api<{orderNo:string}>('/api/restaurant/orders',{method:'POST',body:JSON.stringify({
        orderNo:`R-${Date.now()}`,orderType:selectedTableId?'dine_in':'takeaway',
        tableId:selectedTableId||null,guestCount:1,
        items:[{productId:product.id,quantity:restaurantQty,unitPrice:Number(product.salePrice),course:'main',station:'hot'}],
      })});
      setMessage(`Restaurant order ${result.orderNo} created.`);
      setRestaurantProductId('');setRestaurantQty(1);
      await loadWorkspace();
    } catch(error) {setMessage(error instanceof Error?error.message:'Restaurant order failed.');}
    finally {setOrderBusy(false);}
  }

  function addToCart(product:Product) {
    setCart(current=>{const found=current.find(line=>line.product.id===product.id);return found?current.map(line=>line.product.id===product.id?{...line,quantity:line.quantity+1}:line):[...current,{product,quantity:1}];});
  }
  const cartTotal=cart.reduce((sum,line)=>sum+Number(line.product.salePrice)*line.quantity,0);
  async function checkout() {
    if(!warehouseId||!cart.length) {setMessage('Select an active warehouse and add products first.');return;}
    setCheckoutBusy(true);setMessage('');
    try {
      const result=await api<{invoiceNo:string;grandTotal:string}>('/api/retail/checkout',{method:'POST',body:JSON.stringify({
        invoiceNo:`POS-${new Date().toISOString().replace(/[-:TZ.]/g,'').slice(0,14)}`,
        idempotencyKey:crypto.randomUUID(),currency:'MMK',warehouseId,
        lines:cart.map(line=>({productId:line.product.id,quantity:line.quantity,unitPrice:Number(line.product.salePrice),discountAmount:0})),
        payments:[{method:'cash',amount:Number(cartTotal.toFixed(2))}],
      })});
      setMessage(`Checkout complete: ${result.invoiceNo} · ${Number(result.grandTotal).toLocaleString()} MMK`);
      setCart([]);
      await loadWorkspace();
    } catch(error) {setMessage(error instanceof Error?error.message:'Checkout failed.');}
    finally {setCheckoutBusy(false);}
  }

  useEffect(()=>{void checkDatabase();void checkSession();},[checkDatabase,checkSession]);
  useEffect(()=>{if(user && !isPlatformOwner) void loadWorkspace();},[user,isPlatformOwner,panel,loadWorkspace]);

  async function submitProvisioning(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!isPlatformOwner) { setProvisioningMessage('Active App Owner authorization is required.'); return; }
    setProvisioningBusy(true); setProvisioningMessage('');
    try {
      const result=await api<{tenantId:string;provisioningState:string;created:boolean}>('/api/platform-owner/tenants/provision',{method:'POST',body:JSON.stringify({
        idempotencyKey:crypto.randomUUID(),businessName:provisioningForm.businessName,tenantOwnerEmail:provisioningForm.tenantOwnerEmail,
        businessType:provisioningForm.businessType,tier:provisioningForm.tier,cycle:provisioningForm.cycle,
        unitPriceMinor:Number(provisioningForm.unitPriceMinor),currency:'MMK',region:provisioningForm.region,
      })});
      setProvisioningMessage(`Provisioning ${result.provisioningState}. Store ID: ${result.tenantId}. ${result.created?'Owner membership created.':'Existing owner membership confirmed.'}`);
    } catch(error) { setProvisioningMessage(error instanceof Error?error.message:'Tenant provisioning is not available.'); }
    finally { setProvisioningBusy(false); }
  }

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

    {user && isPlatformOwner && <section className="workspace owner-workspace">
      <p className="eyebrow">APP OWNER CONTROL</p><h2>Tenant onboarding & approval</h2>
      <p className="owner-intro">Create a new independent tenant and approve its verified Google account as tenant owner. This action writes tenant, subscription, provisioning ledger and membership records only after you submit.</p>
      <form className="owner-form" onSubmit={submitProvisioning}>
        <label>Business name<input required minLength={2} maxLength={160} value={provisioningForm.businessName} onChange={e=>setProvisioningForm(v=>({...v,businessName:e.target.value}))}/></label>
        <label>Verified tenant-owner Google email<input required type="email" value={provisioningForm.tenantOwnerEmail} onChange={e=>setProvisioningForm(v=>({...v,tenantOwnerEmail:e.target.value}))}/></label>
        <label>Business type<select value={provisioningForm.businessType} onChange={e=>setProvisioningForm(v=>({...v,businessType:e.target.value as ProvisioningForm['businessType']}))}><option value="dual">Retail + Restaurant</option><option value="retail">Retail</option><option value="restaurant">Restaurant</option></select></label>
        <label>Plan<select value={provisioningForm.tier} onChange={e=>setProvisioningForm(v=>({...v,tier:e.target.value as ProvisioningForm['tier']}))}><option value="free">Free</option><option value="basic">Basic</option><option value="pro">Pro</option><option value="enterprise">Enterprise</option></select></label>
        <label>Billing cycle<select value={provisioningForm.cycle} onChange={e=>setProvisioningForm(v=>({...v,cycle:e.target.value as ProvisioningForm['cycle']}))}><option value="monthly">Monthly</option><option value="annual">Annual</option></select></label>
        <label>Price (MMK)<input required type="number" min="0" step="1" value={provisioningForm.unitPriceMinor} onChange={e=>setProvisioningForm(v=>({...v,unitPriceMinor:e.target.value}))}/></label>
        <label>Region code<input required pattern="[A-Z]{2}-[A-Z0-9-]{2,20}" value={provisioningForm.region} onChange={e=>setProvisioningForm(v=>({...v,region:e.target.value.toUpperCase()}))}/></label>
        <button type="submit" disabled={provisioningBusy}>{provisioningBusy?'Provisioning…':'Create tenant & approve owner'}</button>
      </form>
      {provisioningMessage && <p className="owner-result" role="status">{provisioningMessage}</p>}
      <p className="owner-warning">Provisioning requires the reviewed Auth and Provisioning database roles and migrations 014–017. If those prerequisites are not installed, the server will reject the request safely. Do not retry with an owner credential or run unreviewed SQL.</p>
    </section>}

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
      :isPlatformOwner?<p className="workspace-empty">Use the App Owner onboarding panel above to provision and approve a tenant. POS operations become available after an approved tenant owner signs in with active membership.</p>
      :loading?<p className="workspace-empty">Loading secure tenant data…</p>
      :message?<p className="workspace-error">{message}</p>
      :panel==='retail'?<>
        <div className="retail-layout">
          <div className="data-list product-list">{products.length?products.map(product=><article className="data-row product-row" key={product.id}><div><strong>{product.name}</strong><small>{product.sku||product.barcode||product.itemType}</small></div><strong>{Number(product.salePrice??0).toLocaleString()} MMK</strong><button onClick={()=>addToCart(product)}>Add</button></article>):<p className="workspace-empty">No active products found for this tenant.</p>}</div>
          <aside className="cart-panel"><h3>Current sale</h3><label>Warehouse<select value={warehouseId} onChange={event=>setWarehouseId(event.target.value)}><option value="">Select warehouse</option>{warehouses.map(w=><option key={w.id} value={w.id}>{w.name} ({w.code})</option>)}</select></label>
            {cart.length?cart.map(line=><div className="cart-line" key={line.product.id}><span>{line.product.name}<small>{line.quantity} × {Number(line.product.salePrice).toLocaleString()}</small></span><strong>{(line.quantity*Number(line.product.salePrice)).toLocaleString()}</strong><button className="remove-button" onClick={()=>setCart(current=>current.filter(x=>x.product.id!==line.product.id))}>×</button></div>):<p className="workspace-empty">Add products to start a sale.</p>}
            <div className="cart-total"><span>Total</span><strong>{cartTotal.toLocaleString()} MMK</strong></div>
            <button className="checkout-button" disabled={checkoutBusy||!cart.length||!warehouseId} onClick={()=>void checkout()}>{checkoutBusy?'Processing…':'Complete cash checkout'}</button>
            <small className="cart-note">Cash payment · MMK · Server verifies current prices and stock before committing.</small>
          </aside>
        </div>
      </>
      :<>
        <h3 className="subheading">Create restaurant order</h3>
        <div className="order-entry">
          <label>Menu item<select value={restaurantProductId} onChange={event=>setRestaurantProductId(event.target.value)}><option value="">Select menu item</option>{restaurantProducts.filter(product=>['menu','both'].includes(product.itemType)).map(product=><option key={product.id} value={product.id}>{product.name} · {Number(product.salePrice).toLocaleString()} MMK</option>)}</select></label>
          <label>Quantity<input type="number" min="1" max="99" value={restaurantQty} onChange={event=>setRestaurantQty(Math.max(1,Math.min(99,Number(event.target.value)||1)))}/></label>
          <label>Table (optional)<select value={selectedTableId} onChange={event=>setSelectedTableId(event.target.value)}><option value="">Takeaway</option>{tables.filter(table=>table.status==='free').map(table=><option key={table.id} value={table.id}>{table.name||table.code} · {table.zone}</option>)}</select></label>
          <button disabled={orderBusy||!restaurantProductId} onClick={()=>void createRestaurantOrderNow()}>{orderBusy?'Creating…':'Create order'}</button>
        </div>
        <h3 className="subheading">Restaurant bills & settlement</h3>
        <div className="bill-list">{[...new Map(kitchenItems.map(item=>[item.order_id,item])).values()].map(item=><article className="kitchen-row" key={item.order_id}><div><strong>Order {item.order_no}</strong><small>{item.order_type} · {item.status}</small></div><button onClick={()=>void reviewRestaurantBill(item.order_id)}>{billOrderId===item.order_id?'Refresh bill':'Review bill'}</button></article>)}</div>
        {billSummary&&<aside className="cart-panel bill-panel"><h3>Bill · {billSummary.orderNo}</h3>
          <p>{billSummary.tableName||billSummary.tableCode||'Takeaway'} · {billSummary.paidStatus}</p>
          {billSummary.items.filter(item=>item.status!=='cancelled').map(item=><div className="cart-line" key={item.id}><span>{item.productName}<small>{item.qty} × {Number(item.unitPrice).toLocaleString()} MMK</small></span><strong>{(Number(item.qty)*Number(item.unitPrice)).toLocaleString()} MMK</strong></div>)}
          <div className="cart-total"><span>Amount due</span><strong>{Number(billSummary.total).toLocaleString()} MMK</strong></div>
          <label>Stock warehouse<select value={warehouseId} onChange={event=>setWarehouseId(event.target.value)}><option value="">Select warehouse</option>{warehouses.map(w=><option key={w.id} value={w.id}>{w.name} ({w.code})</option>)}</select></label>
          <button className="checkout-button" disabled={settlementBusy||billSummary.paidStatus==='paid'||billSummary.paidStatus==='voided'||!warehouseId} onClick={()=>void settleRestaurantBill()}>{settlementBusy?'Settling…':'Settle cash & release table'}</button>
          <small className="cart-note">Server uses the locked order total, consumes recipe ingredients FIFO and releases the table only after successful settlement. Cash only; no live payment gateway.</small>
        </aside>}
        <h3 className="subheading">Dining tables</h3>
        <div className="table-grid">{tables.length?tables.map(table=><article className="table-tile" key={table.id}><strong>{table.name||table.code}</strong><small>{table.zone} · {table.seats} seats</small><span className={`table-status ${table.status}`}>{table.status}</span></article>):<p className="workspace-empty">No active restaurant tables found for this tenant.</p>}</div>
        <h3 className="subheading">Kitchen display queue</h3>
        <div className="kitchen-list">{kitchenItems.length?kitchenItems.map(item=><article className="kitchen-row" key={item.item_id}><div><strong>{item.product_name}</strong><small>Order {item.order_no} · {item.order_type} · {item.qty} × · {item.station}</small></div><span className={`table-status ${item.status}`}>{item.status}</span><button disabled={item.status==='served'||item.status==='cancelled'} onClick={async()=>{const next=item.status==='pending'?'preparing':item.status==='preparing'?'ready':'served';try{await api(`/api/restaurant/kitchen-items/${item.item_id}/status`,{method:'PATCH',body:JSON.stringify({status:next})});await loadWorkspace();}catch(error){setMessage(error instanceof Error?error.message:'Kitchen update failed.');}}}>{item.status==='pending'?'Start':item.status==='preparing'?'Mark ready':'Serve'}</button></article>):<p className="workspace-empty">No active kitchen items.</p>}</div>
      </>}
    </section>
    <footer>Independent Neon edition · Original Firebase application remains separate</footer>
  </main>;
}
