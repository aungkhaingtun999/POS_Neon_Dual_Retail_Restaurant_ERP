import { withAuthorizedTenantTransaction } from './db.ts';
import type { AuthorizationPrincipal } from './auth/authorizationPrincipal.ts';

export interface RetailProductSummary {
  id: string;
  sku: string;
  barcode: string | null;
  name: string;
  itemType: string;
  unit: string;
  salePrice: string;
  costPrice: string;
  trackStock: boolean;
  isActive: boolean;
  categoryId: string | null;
}

export async function listRetailProducts(
  principal: AuthorizationPrincipal,
  verifiedTenantId: string,
  options: { search?: string; activeOnly?: boolean; limit?: number } = {},
): Promise<RetailProductSummary[]> {
  if (!verifiedTenantId) throw new Error('Verified tenant context is required.');
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));
  const search = options.search?.trim() ?? '';

  return withAuthorizedTenantTransaction(principal, verifiedTenantId, 'retailCatalogRead', async (client) => {
    const result = await client.query(
      `SELECT id, sku, barcode, name, item_type, unit, sale_price::text, cost_price::text,
              track_stock, is_active, category_id
         FROM public.products
        WHERE tenant_id = $1
          AND ($2::boolean = false OR is_active = true)
          AND ($3::text = '' OR name ILIKE '%' || $3 || '%' OR sku ILIKE '%' || $3 || '%' OR COALESCE(barcode,'') ILIKE '%' || $3 || '%')
        ORDER BY name, id
        LIMIT $4`,
      [verifiedTenantId, options.activeOnly ?? true, search, limit],
    );

    return result.rows.map((row) => ({
      id: row.id,
      sku: row.sku,
      barcode: row.barcode,
      name: row.name,
      itemType: row.item_type,
      unit: row.unit,
      salePrice: row.sale_price,
      costPrice: row.cost_price,
      trackStock: row.track_stock,
      isActive: row.is_active,
      categoryId: row.category_id,
    }));
  });
}
