import { Router, type Request } from 'express';
import { requireSession, requireTenantAccess, requireTenantRoles, type AuthenticatedRequest } from './auth/middleware.ts';
import { listRestaurantTables, setRestaurantTableState } from './restaurantTableService.ts';
import { createRestaurantOrder, listKitchenQueue, transitionKitchenItem, type KitchenItemStatus, type RestaurantOrderInput } from './restaurantService.ts';
import { settleRestaurantOrder, type RestaurantSettlementInput } from './restaurantSettlementService.ts';
import { saveRestaurantRecipe, getRecipeConsumptionEstimate } from './restaurantRecipeService.ts';
import { TenantAuthorizationError, withAuthorizedTenantTransaction } from './db.ts';
import { TENANT_OPERATION_ROLES } from './auth/tenantRoles.ts';

export const restaurantRouter = Router();

function responseStatus(error: unknown, fallback: number): number {
  return error instanceof TenantAuthorizationError ? error.statusCode : fallback;
}
restaurantRouter.use(requireSession, requireTenantAccess);

function access(req: Request) {
  const request = req as AuthenticatedRequest;
  return { auth: request.auth, tenant: request.tenantAccess };
}

restaurantRouter.get('/menu', async (req, res) => {
  const { auth, tenant } = access(req);
  if (!auth || !tenant) { res.status(403).json({ error: 'Tenant access is required.' }); return; }
  try {
    const result = await withAuthorizedTenantTransaction(auth, tenant.tenantId, 'restaurantMenuRead', (client) =>
      client.query(
        `SELECT id,sku,name,item_type AS itemType,sale_price::text AS salePrice
           FROM public.products
          WHERE tenant_id=$1 AND is_active=true AND item_type IN ('menu','both')
          ORDER BY name,id LIMIT 200`,
        [tenant.tenantId],
      ),
    );
    res.json({ products: result.rows });
  } catch (error) {
    res.status(responseStatus(error, 503)).json({ error: error instanceof Error ? error.message : 'Restaurant menu is temporarily unavailable.' });
  }
});

restaurantRouter.get('/tables', async (req, res) => {
  const { auth, tenant } = access(req);
  if (!auth || !tenant) { res.status(403).json({ error: 'Tenant access is required.' }); return; }
  try {
    const locationId = typeof req.query.locationId === 'string' ? req.query.locationId.slice(0, 100) : undefined;
    res.json({ tables: await listRestaurantTables(auth, tenant.tenantId, { locationId }) });
  } catch (error) { res.status(responseStatus(error, 503)).json({ error: error instanceof Error ? error.message : 'Restaurant tables are temporarily unavailable.' }); }
});

restaurantRouter.patch('/tables/:tableId/status', requireTenantRoles(...TENANT_OPERATION_ROLES.restaurantTableStateUpdate), async (req, res) => {
  const { auth, tenant } = access(req);
  const state = req.body?.status;
  if (!auth || !tenant) { res.status(403).json({ error: 'Tenant access is required.' }); return; }
  if (!['free', 'reserved', 'cleaning'].includes(state)) {
    res.status(400).json({ error: 'Unsupported manual table state.' }); return;
  }
  try {
    res.json({ table: await setRestaurantTableState(auth, tenant.tenantId, req.params.tableId, state) });
  } catch (error) {
    res.status(responseStatus(error, 409)).json({ error: error instanceof Error ? error.message : 'Table update failed.' });
  }
});

restaurantRouter.post('/orders', requireTenantRoles(...TENANT_OPERATION_ROLES.restaurantOrderCreate), async (req, res) => {
  const { auth, tenant } = access(req);
  if (!auth || !tenant) { res.status(403).json({ error: 'Tenant access is required.' }); return; }
  const body = req.body as Partial<RestaurantOrderInput> | undefined;
  if (!body || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) {
    res.status(400).json({ error: 'Order items are required and must be within the allowed limit.' }); return;
  }
  try {
    const order = await createRestaurantOrder(auth, tenant.tenantId, {
      orderNo: String(body.orderNo ?? ''),
      orderType: body.orderType as RestaurantOrderInput['orderType'],
      source: body.source,
      locationId: body.locationId ?? null,
      tableId: body.tableId ?? null,
      guestCount: Number(body.guestCount ?? 1),
      customerName: body.customerName ?? null,
      customerPhone: body.customerPhone ?? null,
      deliveryAddress: body.deliveryAddress ?? null,
      note: body.note ?? null,
      items: body.items.map((item) => ({
        productId: String(item.productId ?? ''),
        quantity: Number(item.quantity),
        unitPrice: Number(item.unitPrice),
        course: item.course,
        station: item.station,
        modifiers: item.modifiers,
        note: item.note ?? null,
      })),
    });
    res.status(order.replayed ? 200 : 201).json(order);
  } catch (error) {
    res.status(responseStatus(error, 409)).json({ error: error instanceof Error ? error.message : 'Restaurant order failed.' });
  }
});

restaurantRouter.get('/kitchen-queue', async (req, res) => {
  const { auth, tenant } = access(req);
  if (!auth || !tenant) { res.status(403).json({ error: 'Tenant access is required.' }); return; }
  try {
    const locationId = typeof req.query.locationId === 'string' ? req.query.locationId.slice(0, 100) : undefined;
    res.json({ items: await listKitchenQueue(auth, tenant.tenantId, { locationId }) });
  } catch (error) { res.status(responseStatus(error, 503)).json({ error: error instanceof Error ? error.message : 'Kitchen queue is temporarily unavailable.' }); }
});

restaurantRouter.patch('/kitchen-items/:itemId/status', requireTenantRoles(...TENANT_OPERATION_ROLES.kitchenItemTransition), async (req, res) => {
  const { auth, tenant } = access(req);
  const status = req.body?.status as KitchenItemStatus;
  if (!auth || !tenant) { res.status(403).json({ error: 'Tenant access is required.' }); return; }
  if (!['pending', 'preparing', 'ready', 'served', 'cancelled'].includes(status)) {
    res.status(400).json({ error: 'Unsupported kitchen item status.' }); return;
  }
  try {
    res.json(await transitionKitchenItem(auth, tenant.tenantId, req.params.itemId, status));
  } catch (error) {
    res.status(responseStatus(error, 409)).json({ error: error instanceof Error ? error.message : 'Kitchen status update failed.' });
  }
});

restaurantRouter.get('/orders/:orderId/summary', async (req, res) => {
  const { auth, tenant } = access(req);
  if (!auth || !tenant) { res.status(403).json({ error: 'Tenant access is required.' }); return; }
  try {
    const summary = await withAuthorizedTenantTransaction(auth, tenant.tenantId, 'restaurantOrderSummaryRead', async (client) => {
      const orderResult = await client.query(
        `SELECT o.id, o.order_no AS "orderNo", o.order_type AS "orderType",
                o.status, o.paid_status AS "paidStatus",
                COALESCE(b.subtotal, 0)::numeric(18,2)::text AS subtotal,
                o.discount_amount::text AS "discountAmount",
                o.service_charge::text AS "serviceCharge",
                o.tax_amount::text AS "taxAmount",
                GREATEST(0, COALESCE(b.subtotal, 0) - o.discount_amount + o.service_charge + o.tax_amount)::numeric(18,2)::text AS total,
                o.table_id AS "tableId", t.name AS "tableName", t.code AS "tableCode",
                s.id AS "saleId", s.invoice_no AS "invoiceNo"
           FROM public.kitchen_orders o
           LEFT JOIN (
             SELECT tenant_id, order_id, SUM(qty * unit_price) AS subtotal
               FROM public.kitchen_order_items
              WHERE status <> 'cancelled'
              GROUP BY tenant_id, order_id
           ) b ON b.tenant_id = o.tenant_id AND b.order_id = o.id
           LEFT JOIN public.restaurant_tables t
             ON t.tenant_id = o.tenant_id AND t.id = o.table_id
           LEFT JOIN public.sales s
             ON s.tenant_id = o.tenant_id
            AND s.idempotency_key = 'restaurant-order:' || o.id
          WHERE o.tenant_id = $1 AND o.id = $2`,
        [tenant.tenantId, req.params.orderId],
      );
      const order = orderResult.rows[0];
      if (!order) return null;
      const itemResult = await client.query(
        `SELECT id, product_name AS "productName", qty::text,
                unit_price::text AS "unitPrice", course, station, status
           FROM public.kitchen_order_items
          WHERE tenant_id = $1 AND order_id = $2
          ORDER BY created_at, id`,
        [tenant.tenantId, order.id],
      );
      return { ...order, items: itemResult.rows };
    });
    if (!summary) { res.status(404).json({ error: 'Restaurant order was not found.' }); return; }
    res.json({ order: summary });
  } catch (error) {
    res.status(responseStatus(error, 503)).json({ error: error instanceof Error ? error.message : 'Restaurant order summary is temporarily unavailable.' });
  }
});

restaurantRouter.post('/orders/:orderId/settle', requireTenantRoles(...TENANT_OPERATION_ROLES.restaurantSettlement), async (req, res) => {
  const { auth, tenant } = access(req);
  if (!auth || !tenant) { res.status(403).json({ error: 'Tenant access is required.' }); return; }
  const body = req.body as Partial<RestaurantSettlementInput> | undefined;
  if (!body || !Array.isArray(body.payments) || body.payments.length < 1 || body.payments.length > 10) {
    res.status(400).json({ error: 'Settlement payments are required.' }); return;
  }
  try {
    const result = await settleRestaurantOrder(auth, tenant.tenantId, {
      orderId: req.params.orderId,
      warehouseId: String(body.warehouseId ?? ''),
      invoiceNo: String(body.invoiceNo ?? ''),
      payments: body.payments.map((payment) => ({
        method: String(payment.method ?? ''),
        amount: Number(payment.amount),
        reference: payment.reference ?? null,
      })),
      cashierId: auth.userId,
      cashierName: auth.email,
      currency: body.currency === 'USD' || body.currency === 'THB' ? body.currency : 'MMK',
    });
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (error) {
    res.status(responseStatus(error, 409)).json({ error: error instanceof Error ? error.message : 'Restaurant settlement failed.' });
  }
});

restaurantRouter.put('/recipes/:menuProductId', requireTenantRoles(...TENANT_OPERATION_ROLES.restaurantRecipeSave), async (req, res) => {
  const { auth, tenant } = access(req);
  if (!auth || !tenant) { res.status(403).json({ error: 'Tenant access is required.' }); return; }
  const body = req.body;
  if (!Array.isArray(body?.ingredients) || body.ingredients.length < 1 || body.ingredients.length > 100) {
    res.status(400).json({ error: 'Recipe ingredients are required.' }); return;
  }
  try {
    const result = await saveRestaurantRecipe(auth, tenant.tenantId, {
      menuProductId: req.params.menuProductId,
      yieldQuantity: Number(body.yieldQuantity),
      instructions: typeof body.instructions === 'string' ? body.instructions.slice(0, 2000) : null,
      ingredients: body.ingredients.map((item: any) => ({
        ingredientProductId: String(item.ingredientProductId ?? ''),
        quantity: Number(item.quantity),
        unit: String(item.unit ?? ''),
      })),
    });
    res.json(result);
  } catch (error) {
    res.status(responseStatus(error, 409)).json({ error: error instanceof Error ? error.message : 'Recipe update failed.' });
  }
});

restaurantRouter.get('/recipes/:menuProductId/estimate', async (req, res) => {
  const { auth, tenant } = access(req);
  if (!auth || !tenant) { res.status(403).json({ error: 'Tenant access is required.' }); return; }
  const quantity = Number(req.query.quantity ?? 1);
  try {
    res.json({ ingredients: await getRecipeConsumptionEstimate(auth, tenant.tenantId, req.params.menuProductId, quantity) });
  } catch (error) {
    res.status(responseStatus(error, 400)).json({ error: error instanceof Error ? error.message : 'Recipe estimate failed.' });
  }
});
