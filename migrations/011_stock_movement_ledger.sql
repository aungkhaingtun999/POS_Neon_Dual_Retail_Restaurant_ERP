BEGIN;

-- Inventory movement ledger required by retail checkout and restaurant recipe FIFO.
-- Additive only: this migration does not backfill or mutate existing inventory balances/batches.
-- IF NOT EXISTS alone does not retrofit an older stock_movements table, so the
-- guarded constraint block below brings an existing table up to the tenant-safe shape.

CREATE TABLE IF NOT EXISTS public.stock_movements (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  product_id text NOT NULL,
  product_name text NOT NULL,
  warehouse_id text NOT NULL,
  movement_type text NOT NULL,
  qty_change numeric(18,3) NOT NULL CHECK (qty_change <> 0),
  unit_cost numeric(18,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  ref_no text,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, product_id) REFERENCES public.products(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses(tenant_id, id) ON DELETE RESTRICT
);

-- Retrofit the constraints when stock_movements already exists. These checks
-- intentionally fail closed if existing rows contain orphaned tenant references
-- or quantities/costs outside the application precision contract.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.stock_movements'::regclass
       AND conname = 'uq_stock_movements_tenant_id'
  ) THEN
    ALTER TABLE public.stock_movements
      ADD CONSTRAINT uq_stock_movements_tenant_id UNIQUE (tenant_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.stock_movements'::regclass
       AND conname = 'fk_stock_movements_tenant'
  ) THEN
    ALTER TABLE public.stock_movements
      ADD CONSTRAINT fk_stock_movements_tenant
      FOREIGN KEY (tenant_id) REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.stock_movements'::regclass
       AND conname = 'fk_stock_movements_tenant_product'
  ) THEN
    ALTER TABLE public.stock_movements
      ADD CONSTRAINT fk_stock_movements_tenant_product
      FOREIGN KEY (tenant_id, product_id)
      REFERENCES public.products(tenant_id, id) ON DELETE RESTRICT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.stock_movements'::regclass
       AND conname = 'fk_stock_movements_tenant_warehouse'
  ) THEN
    ALTER TABLE public.stock_movements
      ADD CONSTRAINT fk_stock_movements_tenant_warehouse
      FOREIGN KEY (tenant_id, warehouse_id)
      REFERENCES public.warehouses(tenant_id, id) ON DELETE RESTRICT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.stock_movements'::regclass
       AND conname = 'ck_stock_movements_qty_precision'
  ) THEN
    ALTER TABLE public.stock_movements
      ADD CONSTRAINT ck_stock_movements_qty_precision
      CHECK (qty_change = round(qty_change, 3));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.stock_movements'::regclass
       AND conname = 'ck_stock_movements_cost_precision'
  ) THEN
    ALTER TABLE public.stock_movements
      ADD CONSTRAINT ck_stock_movements_cost_precision
      CHECK (unit_cost = round(unit_cost, 2));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_stock_movements_tenant_product_created
  ON public.stock_movements (tenant_id, product_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_stock_movements_tenant_warehouse_created
  ON public.stock_movements (tenant_id, warehouse_id, created_at DESC);

-- The ledger is tenant data. Protect it even if the runtime role is not the
-- table owner, and do not rely on migration 008's one-time table grant loop:
-- migration 011 creates this table after migration 008 has already run.
ALTER TABLE public.stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_movements FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.stock_movements;
CREATE POLICY tenant_isolation
  ON public.stock_movements
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), ''));

REVOKE ALL ON TABLE public.stock_movements FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE public.stock_movements TO pos_neon_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON TABLE public.stock_movements FROM pos_neon_app;

COMMIT;
