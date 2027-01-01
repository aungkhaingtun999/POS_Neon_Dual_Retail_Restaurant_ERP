-- Persist the immutable warehouse selected at checkout/settlement.
-- Legacy sales remain NULL; every new Retail/Restaurant sale writes a tenant-owned warehouse.
BEGIN;

ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS warehouse_id text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'fk_sales_tenant_warehouse'
       AND conrelid = 'public.sales'::regclass
  ) THEN
    ALTER TABLE public.sales
      ADD CONSTRAINT fk_sales_tenant_warehouse
      FOREIGN KEY (tenant_id, warehouse_id)
      REFERENCES public.warehouses (tenant_id, id)
      ON DELETE RESTRICT;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'ck_sales_warehouse_id_nonblank'
       AND conrelid = 'public.sales'::regclass
  ) THEN
    ALTER TABLE public.sales
      ADD CONSTRAINT ck_sales_warehouse_id_nonblank
      CHECK (warehouse_id IS NULL OR length(btrim(warehouse_id)) > 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_sales_tenant_warehouse_sold_at
  ON public.sales (tenant_id, warehouse_id, sold_at DESC)
  WHERE warehouse_id IS NOT NULL;

COMMENT ON COLUMN public.sales.warehouse_id IS
  'Immutable tenant-owned warehouse selected when the sale was created; NULL is retained for legacy sales.';

COMMIT;
