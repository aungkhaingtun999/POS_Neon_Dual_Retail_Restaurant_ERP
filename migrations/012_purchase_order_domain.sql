BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Purchase-order domain foundation. This migration deliberately does not
-- mutate inventory: receiving/posting is a separate transactional service.
CREATE TABLE IF NOT EXISTS public.purchase_orders (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  po_number text NOT NULL,
  supplier_id text NOT NULL,
  supplier_name text NOT NULL,
  warehouse_id text NOT NULL,
  warehouse_name text,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','pending_checker','approved','rejected',
      'pending_receive_check','partially_received','completed',
      'completed_variance','cancelled')),
  cost_policy text NOT NULL DEFAULT 'wac'
    CHECK (cost_policy IN ('last_cost','wac')),
  source_type text NOT NULL DEFAULT 'manual'
    CHECK (source_type IN ('manual','bulk_import')),
  import_file_name text,
  expected_date date,
  supplier_invoice_no text,
  due_date date,
  note text,
  currency char(3) NOT NULL DEFAULT 'MMK',
  ordered_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (ordered_total >= 0),
  received_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (received_total >= 0),
  paid_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  paid_method text CHECK (paid_method IS NULL OR paid_method IN
    ('cash','bank','kpay','wave_money','other','credit_note')),
  maker_id text NOT NULL,
  maker_name text NOT NULL,
  maker_email text,
  maker_role text,
  checker_id text,
  checker_name text,
  checker_email text,
  checker_role text,
  checked_at timestamptz,
  checker_comment text,
  admin_override boolean NOT NULL DEFAULT false,
  override_reason text,
  receive_maker_id text,
  receive_checker_id text,
  receive_checked_at timestamptz,
  receive_admin_override boolean NOT NULL DEFAULT false,
  receive_override_reason text,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  has_variance boolean NOT NULL DEFAULT false,
  idempotency_key text,
  request_fingerprint text,
  posted_purchase_id text,
  posted_at timestamptz,
  cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,po_number),
  UNIQUE (tenant_id,idempotency_key),
  FOREIGN KEY (tenant_id,supplier_id)
    REFERENCES public.suppliers(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,warehouse_id)
    REFERENCES public.warehouses(tenant_id,id) ON DELETE RESTRICT,
  CHECK (checker_id IS NULL OR checker_id <> maker_id OR
    (admin_override AND length(trim(coalesce(override_reason,''))) >= 5)),
  CHECK (receive_checker_id IS NULL OR receive_maker_id IS NULL OR
    receive_checker_id <> receive_maker_id OR
    (receive_admin_override AND length(trim(coalesce(receive_override_reason,''))) >= 5)),
  CHECK (posted_at IS NULL OR status IN ('partially_received','completed','completed_variance'))
);

ALTER TABLE public.purchase_orders ADD COLUMN IF NOT EXISTS request_fingerprint text;

CREATE INDEX IF NOT EXISTS idx_purchase_orders_tenant_status_created
  ON public.purchase_orders(tenant_id,status,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_purchase_orders_tenant_supplier_created
  ON public.purchase_orders(tenant_id,supplier_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_purchase_orders_tenant_warehouse_status
  ON public.purchase_orders(tenant_id,warehouse_id,status);

CREATE TABLE IF NOT EXISTS public.purchase_order_items (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  po_id text NOT NULL,
  product_id text,
  sku text NOT NULL,
  barcode text,
  product_name text NOT NULL,
  unit text NOT NULL DEFAULT 'PCS',
  is_new_product boolean NOT NULL DEFAULT false,
  is_extra_item boolean NOT NULL DEFAULT false,
  ordered_qty numeric(18,3) NOT NULL DEFAULT 0 CHECK (ordered_qty >= 0),
  unit_cost_ordered numeric(18,2) NOT NULL DEFAULT 0 CHECK (unit_cost_ordered >= 0),
  received_qty numeric(18,3) NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  bonus_qty numeric(18,3) NOT NULL DEFAULT 0 CHECK (bonus_qty >= 0),
  unit_cost_received numeric(18,2) NOT NULL DEFAULT 0 CHECK (unit_cost_received >= 0),
  variance_reason text NOT NULL DEFAULT 'none'
    CHECK (variance_reason IN ('none','short_delivery','over_delivery','damaged',
      'bonus_foc','wrong_item','price_change','extra_item','other')),
  variance_note text,
  batch_no text,
  expiry_date date,
  previous_stock numeric(18,3),
  previous_cost numeric(18,2),
  applied_unit_cost numeric(18,2),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  FOREIGN KEY (tenant_id,po_id)
    REFERENCES public.purchase_orders(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,product_id)
    REFERENCES public.products(tenant_id,id) ON DELETE RESTRICT,
  CHECK ((received_qty = ordered_qty AND NOT is_extra_item) OR variance_reason <> 'none'),
  CHECK (variance_reason <> 'other' OR length(trim(coalesce(variance_note,''))) > 0),
  CHECK (ordered_qty = round(ordered_qty,3) AND received_qty = round(received_qty,3)
    AND bonus_qty = round(bonus_qty,3)),
  CHECK (unit_cost_ordered = round(unit_cost_ordered,2)
    AND unit_cost_received = round(unit_cost_received,2))
);

CREATE INDEX IF NOT EXISTS idx_purchase_order_items_tenant_po
  ON public.purchase_order_items(tenant_id,po_id);
CREATE INDEX IF NOT EXISTS idx_purchase_order_items_tenant_product
  ON public.purchase_order_items(tenant_id,product_id) WHERE product_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_purchase_order_items_tenant_sku
  ON public.purchase_order_items(tenant_id,sku);

CREATE TABLE IF NOT EXISTS public.po_audit_logs (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  po_id text NOT NULL,
  po_number text NOT NULL,
  action text NOT NULL CHECK (action IN
    ('CREATED','IMPORTED_DRAFT','UPDATED_DRAFT','SUBMITTED_FOR_CHECK',
     'RETURNED_TO_DRAFT','APPROVED','REJECTED','ADMIN_OVERRIDE_APPROVED',
     'SUBMITTED_FOR_RECEIVE_CHECK','RECEIPT_POSTED','RECEIPT_POSTED_PARTIAL',
     'RECEIPT_POSTED_VARIANCE','CANCELLED')),
  from_status text,
  to_status text NOT NULL,
  actor_id text NOT NULL,
  actor_name text NOT NULL,
  actor_email text,
  actor_role text,
  admin_override boolean NOT NULL DEFAULT false,
  comment text,
  meta_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id,po_id)
    REFERENCES public.purchase_orders(tenant_id,id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_po_audit_tenant_po_created
  ON public.po_audit_logs(tenant_id,po_id,created_at DESC);

CREATE OR REPLACE FUNCTION public.fn_reject_po_audit_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'po_audit_logs is append-only; corrections require compensating entries.';
END;
$$;
DROP TRIGGER IF EXISTS trg_po_audit_immutable ON public.po_audit_logs;
CREATE TRIGGER trg_po_audit_immutable
  BEFORE UPDATE OR DELETE ON public.po_audit_logs
  FOR EACH ROW EXECUTE FUNCTION public.fn_reject_po_audit_mutation();

-- Tenant isolation is fail-closed when app.current_tenant_id is absent.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['purchase_orders','purchase_order_items','po_audit_logs']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I',t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'',true),'''')) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'',true),''''))',
      t
    );
  END LOOP;
END $$;

REVOKE ALL ON TABLE public.purchase_orders, public.purchase_order_items, public.po_audit_logs FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.purchase_orders, public.purchase_order_items TO pos_neon_app;
GRANT SELECT, INSERT ON TABLE public.po_audit_logs TO pos_neon_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.po_audit_logs FROM pos_neon_app;

COMMIT;
