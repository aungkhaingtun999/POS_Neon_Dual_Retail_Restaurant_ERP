import { Router } from 'express';
import { requireSession, requireTenantAccess, requireTenantRoles, type AuthenticatedRequest } from './auth/middleware.ts';
import { listRetailProducts } from './retailCatalogService.ts';
import { TenantAuthorizationError, withAuthorizedTenantTransaction } from './db.ts';
import { TENANT_OPERATION_ROLES } from './auth/tenantRoles.ts';
import { completeRetailCheckout, type RetailCheckoutInput } from './retailCheckoutService.ts';

export const retailRouter = Router();

function responseStatus(error: unknown, fallback: number): number {
  return error instanceof TenantAuthorizationError ? error.statusCode : fallback;
}

retailRouter.use(requireSession, requireTenantAccess);

retailRouter.get('/products', async (req, res) => {
  const request = req as AuthenticatedRequest;
  const auth = request.auth;
  const tenant = request.tenantAccess;
  if (!auth || !tenant) {
    res.status(403).json({ error: 'Tenant access is required.' });
    return;
  }
  const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 100;
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 100;
  const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 120) : '';
  try {
    const products = await listRetailProducts(auth, tenant.tenantId, { search, activeOnly: true, limit });
    res.json({ products });
  } catch (error) {
    res.status(responseStatus(error, 503)).json({ error: error instanceof Error ? error.message : 'Retail catalog is temporarily unavailable.' });
  }
});

retailRouter.get('/warehouses', async (req, res) => {
  const request = req as AuthenticatedRequest;
  const auth = request.auth;
  const tenant = request.tenantAccess;
  if (!auth || !tenant) { res.status(403).json({ error: 'Tenant access is required.' }); return; }
  try {
    const result = await withAuthorizedTenantTransaction(auth, tenant.tenantId, 'warehouseRead', (client) =>
      client.query(
        'SELECT id,name,code,is_default FROM public.warehouses WHERE tenant_id=$1 AND is_active=true ORDER BY is_default DESC,name,id',
        [tenant.tenantId],
      ),
    );
    res.json({ warehouses: result.rows });
  } catch (error) {
    res.status(responseStatus(error, 503)).json({ error: error instanceof Error ? error.message : 'Warehouse list is temporarily unavailable.' });
  }
});

retailRouter.post('/checkout', requireTenantRoles(...TENANT_OPERATION_ROLES.retailCheckout), async (req, res) => {
  const auth = (req as AuthenticatedRequest).auth;
  const tenant = (req as AuthenticatedRequest).tenantAccess;
  if (!auth || !tenant) {
    res.status(403).json({ error: 'Tenant access is required.' });
    return;
  }
  const body = req.body as Partial<RetailCheckoutInput> | undefined;
  if (!body || !Array.isArray(body.lines) || !Array.isArray(body.payments)) {
    res.status(400).json({ error: 'Checkout lines and payments are required.' });
    return;
  }
  if (body.lines.length < 1 || body.lines.length > 100 || body.payments.length < 1 || body.payments.length > 10) {
    res.status(400).json({ error: 'Checkout item or payment count is outside the allowed range.' });
    return;
  }
  try {
    const result = await completeRetailCheckout(auth, tenant.tenantId, {
      invoiceNo: String(body.invoiceNo ?? ''),
      idempotencyKey: String(body.idempotencyKey ?? ''),
      currency: body.currency === 'USD' || body.currency === 'THB' ? body.currency : 'MMK',
      locationId: body.locationId ?? null,
      warehouseId: String(body.warehouseId ?? ''),
      customerId: body.customerId ?? null,
      // Actor identity is always taken from the verified server session.
      cashierId: auth.userId,
      cashierName: auth.email,
      lines: body.lines.map((line) => ({
        productId: String(line.productId ?? ''),
        quantity: Number(line.quantity),
        unitPrice: Number(line.unitPrice),
        discountAmount: Number(line.discountAmount ?? 0),
      })),
      payments: body.payments.map((payment) => ({
        method: String(payment.method ?? ''),
        amount: Number(payment.amount),
        reference: payment.reference ?? null,
      })),
    });
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Checkout failed.';
    const clientError = /required|invalid|exceeds|equal|unavailable|changed|insufficient|outside|found/i.test(message);
    res.status(responseStatus(error, clientError ? 400 : 409)).json({ error: message });
  }
});
