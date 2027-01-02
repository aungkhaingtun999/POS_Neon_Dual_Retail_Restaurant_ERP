import { Router } from 'express';
import {
  requirePlatformOwner,
  requireSession,
  type AuthenticatedRequest,
} from './auth/middleware.ts';
import { createAuthRateLimiter } from './auth/rateLimit.ts';
import { PlatformOwnerAuthorizationError } from './auth/platformOwnerAuthorization.ts';
import { ProvisioningInputError } from './platformOwner/provisioningRequest.ts';
import {
  ProvisioningLedgerConflictError,
  ProvisioningLedgerInvariantError,
} from './platformOwner/provisioningLedgerRepository.ts';
import { BusinessTenantProvisioningConflictError } from './platformOwner/businessTenantWriter.ts';
import { provisionTenantWithOwnerMembership } from './platformOwner/provisioningOrchestrator.ts';

export const platformOwnerRouter = Router();

// The request principal is resolved from the HttpOnly session cookie. The
// orchestration layer independently revalidates the exact session and owner
// authorization in every Auth transaction before committing any phase.
platformOwnerRouter.use(requireSession, requirePlatformOwner);

platformOwnerRouter.post(
  '/tenants/provision',
  createAuthRateLimiter('platform-owner-provision', 5, 900),
  async (req, res) => {
    const principal = (req as AuthenticatedRequest).auth;
    if (!principal) {
      res.status(401).json({ error: 'Sign-in required.' });
      return;
    }
    try {
      const result = await provisionTenantWithOwnerMembership(principal, req.body);
      res.status(result.created ? 201 : 200).json({
        tenantId: result.tenantId,
        provisioningState: result.ledger.state,
        created: result.created,
      });
    } catch (error) {
      if (error instanceof PlatformOwnerAuthorizationError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      if (error instanceof ProvisioningInputError) {
        res.status(400).json({ error: error.message, field: error.field });
        return;
      }
      if (error instanceof ProvisioningLedgerConflictError
        || error instanceof BusinessTenantProvisioningConflictError) {
        res.status(409).json({ error: error.message });
        return;
      }
      if (error instanceof ProvisioningLedgerInvariantError) {
        res.status(409).json({ error: error.message });
        return;
      }
      // Do not leak database details, credentials, or internal stack traces.
      res.status(503).json({ error: 'Tenant provisioning could not be completed. Retry with the same idempotency key or request App Owner reconciliation.' });
    }
  },
);
