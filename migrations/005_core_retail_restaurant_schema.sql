-- Core dual Retail + Restaurant POS schema for Neon PostgreSQL.
-- Additive/idempotent migration. Existing billing, accounting, purchasing and transfer tables are preserved.
BEGIN;

CREATE TABLE IF NOT EXISTS public.business_locations (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  name text NOT NULL,
  location_type text NOT NULL DEFAULT 'retail' CHECK (location_type IN ('retail','restaurant','hybrid','warehouse')),
  address text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id)
);

CREATE TABLE IF NOT EXISTS public.product_categories (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  name text NOT NULL,
  parent_id text,
  item_type text NOT NULL DEFAULT 'retail' CHECK (item_type IN ('retail','menu','ingredient','both')),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  FOREIGN KEY (tenant_id,parent_id) REFERENCES public.product_categories(tenant_id,id)
);

CREATE TABLE IF NOT EXISTS public.products (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  sku text NOT NULL,
  barcode text,
  name text NOT NULL,
  category_id text,
  item_type text NOT NULL DEFAULT 'retail' CHECK (item_type IN ('retail','menu','ingredient','both')),
  unit text NOT NULL DEFAULT 'PCS',
  sale_price numeric(18,2) NOT NULL DEFAULT 0 CHECK (sale_price >= 0),
  cost_price numeric(18,2) NOT NULL DEFAULT 0 CHECK (cost_price >= 0),
  track_stock boolean NOT NULL DEFAULT true,
  is_active boolean NOT NULL DEFAULT true,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,sku),
  FOREIGN KEY (tenant_id,category_id) REFERENCES public.product_categories(tenant_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_products_tenant_barcode ON public.products(tenant_id,barcode) WHERE barcode IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.warehouses (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  location_id text,
  name text NOT NULL,
  code text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,code),
  FOREIGN KEY (tenant_id,location_id) REFERENCES public.business_locations(tenant_id,id)
);

CREATE TABLE IF NOT EXISTS public.inventory_batches (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  product_id text NOT NULL,
  warehouse_id text NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('opening','purchase','refund','adjustment')),
  source_id text,
  batch_no text,
  received_qty numeric(18,3) NOT NULL CHECK (received_qty > 0),
  remaining_qty numeric(18,3) NOT NULL CHECK (remaining_qty >= 0 AND remaining_qty <= received_qty),
  unit_cost numeric(18,2) NOT NULL CHECK (unit_cost >= 0),
  expiry_date date,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  FOREIGN KEY (tenant_id,product_id) REFERENCES public.products(tenant_id,id),
  FOREIGN KEY (tenant_id,warehouse_id) REFERENCES public.warehouses(tenant_id,id)
);
CREATE INDEX IF NOT EXISTS idx_inventory_batches_fifo ON public.inventory_batches(tenant_id,product_id,warehouse_id,received_at,id) WHERE remaining_qty > 0;

CREATE TABLE IF NOT EXISTS public.inventory_balances (
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  product_id text NOT NULL,
  warehouse_id text NOT NULL,
  quantity numeric(18,3) NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,product_id,warehouse_id),
  FOREIGN KEY (tenant_id,product_id) REFERENCES public.products(tenant_id,id),
  FOREIGN KEY (tenant_id,warehouse_id) REFERENCES public.warehouses(tenant_id,id)
);

CREATE TABLE IF NOT EXISTS public.customers (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  name text NOT NULL,
  phone text,
  email text,
  address text,
  loyalty_points integer NOT NULL DEFAULT 0 CHECK (loyalty_points >= 0),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id)
);

CREATE TABLE IF NOT EXISTS public.suppliers (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  name text NOT NULL,
  phone text,
  email text,
  address text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id)
);

CREATE TABLE IF NOT EXISTS public.sales (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  location_id text,
  invoice_no text NOT NULL,
  customer_id text,
  order_type text NOT NULL DEFAULT 'retail' CHECK (order_type IN ('retail','dine_in','takeaway','delivery','qr_order')),
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('draft','completed','voided','refunded','partially_refunded')),
  subtotal numeric(18,2) NOT NULL DEFAULT 0,
  discount_total numeric(18,2) NOT NULL DEFAULT 0,
  tax_total numeric(18,2) NOT NULL DEFAULT 0,
  grand_total numeric(18,2) NOT NULL DEFAULT 0,
  paid_total numeric(18,2) NOT NULL DEFAULT 0,
  currency char(3) NOT NULL DEFAULT 'MMK',
  idempotency_key text NOT NULL,
  cashier_id text,
  cashier_name text,
  sold_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,invoice_no),
  UNIQUE (tenant_id,idempotency_key),
  FOREIGN KEY (tenant_id,location_id) REFERENCES public.business_locations(tenant_id,id),
  FOREIGN KEY (tenant_id,customer_id) REFERENCES public.customers(tenant_id,id)
);
CREATE INDEX IF NOT EXISTS idx_sales_tenant_sold_at ON public.sales(tenant_id,sold_at DESC);

CREATE TABLE IF NOT EXISTS public.sale_items (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  sale_id text NOT NULL,
  product_id text NOT NULL,
  product_name text NOT NULL,
  qty numeric(18,3) NOT NULL CHECK (qty > 0),
  unit_price numeric(18,2) NOT NULL CHECK (unit_price >= 0),
  unit_cost numeric(18,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  discount_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  line_total numeric(18,2) NOT NULL CHECK (line_total >= 0),
  UNIQUE (tenant_id,id),
  FOREIGN KEY (tenant_id,sale_id) REFERENCES public.sales(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,product_id) REFERENCES public.products(tenant_id,id)
);

CREATE TABLE IF NOT EXISTS public.sale_payments (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  sale_id text NOT NULL,
  method text NOT NULL,
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  reference text,
  paid_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  FOREIGN KEY (tenant_id,sale_id) REFERENCES public.sales(tenant_id,id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.refunds (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  sale_id text NOT NULL,
  refund_no text NOT NULL,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('pending','completed','rejected','voided')),
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  reason text NOT NULL,
  idempotency_key text NOT NULL,
  actor_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,refund_no),
  UNIQUE (tenant_id,idempotency_key),
  FOREIGN KEY (tenant_id,sale_id) REFERENCES public.sales(tenant_id,id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.restaurant_tables (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  location_id text,
  code text NOT NULL,
  name text NOT NULL,
  zone text NOT NULL DEFAULT 'Main Hall',
  seats integer NOT NULL DEFAULT 4 CHECK (seats > 0),
  status text NOT NULL DEFAULT 'free' CHECK (status IN ('free','occupied','cleaning','reserved')),
  active_order_id text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,location_id,code),
  FOREIGN KEY (tenant_id,location_id) REFERENCES public.business_locations(tenant_id,id)
);

CREATE TABLE IF NOT EXISTS public.kitchen_orders (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  location_id text,
  table_id text,
  order_no text NOT NULL,
  order_type text NOT NULL CHECK (order_type IN ('dine_in','takeaway','delivery','qr_order')),
  source text NOT NULL DEFAULT 'pos' CHECK (source IN ('pos','qr','grabfood','foodpanda','web')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','preparing','ready','served','cancelled')),
  paid_status text NOT NULL DEFAULT 'unpaid' CHECK (paid_status IN ('unpaid','partially_paid','paid','voided')),
  guest_count integer NOT NULL DEFAULT 1 CHECK (guest_count > 0),
  customer_name text,
  customer_phone text,
  delivery_address text,
  subtotal numeric(18,2) NOT NULL DEFAULT 0,
  discount_amount numeric(18,2) NOT NULL DEFAULT 0,
  service_charge numeric(18,2) NOT NULL DEFAULT 0,
  tax_amount numeric(18,2) NOT NULL DEFAULT 0,
  total numeric(18,2) NOT NULL DEFAULT 0,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,order_no),
  FOREIGN KEY (tenant_id,location_id) REFERENCES public.business_locations(tenant_id,id),
  FOREIGN KEY (tenant_id,table_id) REFERENCES public.restaurant_tables(tenant_id,id)
);
CREATE INDEX IF NOT EXISTS idx_kitchen_orders_kds ON public.kitchen_orders(tenant_id,location_id,status,created_at);

CREATE TABLE IF NOT EXISTS public.kitchen_order_items (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  order_id text NOT NULL,
  product_id text NOT NULL,
  product_name text NOT NULL,
  qty numeric(18,3) NOT NULL CHECK (qty > 0),
  unit_price numeric(18,2) NOT NULL CHECK (unit_price >= 0),
  course text NOT NULL DEFAULT 'main' CHECK (course IN ('drink','starter','main','dessert')),
  station text NOT NULL DEFAULT 'hot',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','preparing','ready','served','cancelled')),
  modifiers jsonb NOT NULL DEFAULT '[]'::jsonb,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  FOREIGN KEY (tenant_id,order_id) REFERENCES public.kitchen_orders(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,product_id) REFERENCES public.products(tenant_id,id)
);

CREATE TABLE IF NOT EXISTS public.recipes (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  menu_product_id text NOT NULL,
  yield_qty numeric(18,3) NOT NULL DEFAULT 1 CHECK (yield_qty > 0),
  instructions text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,menu_product_id),
  FOREIGN KEY (tenant_id,menu_product_id) REFERENCES public.products(tenant_id,id)
);

CREATE TABLE IF NOT EXISTS public.recipe_ingredients (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  recipe_id text NOT NULL,
  ingredient_product_id text NOT NULL,
  qty numeric(18,3) NOT NULL CHECK (qty > 0),
  unit text NOT NULL,
  UNIQUE (tenant_id,id),
  FOREIGN KEY (tenant_id,recipe_id) REFERENCES public.recipes(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,ingredient_product_id) REFERENCES public.products(tenant_id,id)
);

-- Apply tenant RLS consistently to every tenant-owned table created above.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'business_locations','product_categories','products','warehouses','inventory_batches',
    'inventory_balances','customers','suppliers','sales','sale_items','sale_payments',
    'refunds','restaurant_tables','kitchen_orders','kitchen_order_items','recipes','recipe_ingredients'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), ''''))',
      t
    );
  END LOOP;
END $$;

COMMIT;
