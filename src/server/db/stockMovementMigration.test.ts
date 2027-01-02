import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const migration008 = readFileSync(new URL('../../../migrations/008_least_privilege_runtime_role.sql', import.meta.url), 'utf8');
const migration011 = readFileSync(new URL('../../../migrations/011_stock_movement_ledger.sql', import.meta.url), 'utf8');

test('runtime role grant loop excludes the append-only stock movement ledger', () => {
  const exclusion = migration008.match(/tablename NOT IN \(([\s\S]*?)\)/);
  assert.ok(exclusion, 'migration 008 must retain an explicit table grant exclusion list');
  assert.match(exclusion[1], /'stock_movements'/);
});

test('stock movement migration enforces tenant RLS and append-only runtime grants', () => {
  assert.match(migration011, /ALTER TABLE public\.stock_movements ENABLE ROW LEVEL SECURITY/);
  assert.match(migration011, /ALTER TABLE public\.stock_movements FORCE ROW LEVEL SECURITY/);
  assert.match(migration011, /CREATE POLICY tenant_isolation[\s\S]*?WITH CHECK \(tenant_id = NULLIF\(current_setting\('app\.current_tenant_id', true\), ''\)\)/);
  assert.match(migration011, /GRANT SELECT, INSERT ON TABLE public\.stock_movements TO pos_neon_app/);
  assert.match(migration011, /REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER[\s\S]*?ON TABLE public\.stock_movements FROM pos_neon_app/);
});

test('stock movement migration retrofits tenant-safe foreign keys on an existing ledger', () => {
  assert.match(migration011, /fk_stock_movements_tenant[\s\S]*?FOREIGN KEY \(tenant_id\) REFERENCES public\.tenants\(tenant_id\)/);
  assert.match(migration011, /fk_stock_movements_tenant_product[\s\S]*?FOREIGN KEY \(tenant_id, product_id\)[\s\S]*?REFERENCES public\.products\(tenant_id, id\)/);
  assert.match(migration011, /fk_stock_movements_tenant_warehouse[\s\S]*?FOREIGN KEY \(tenant_id, warehouse_id\)[\s\S]*?REFERENCES public\.warehouses\(tenant_id, id\)/);
  assert.match(migration011, /ck_stock_movements_qty_precision/);
  assert.match(migration011, /ck_stock_movements_cost_precision/);
});
