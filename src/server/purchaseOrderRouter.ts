import { Router } from 'express';
import { requireSession, requireTenantAccess, requireTenantRoles, type AuthenticatedRequest } from './auth/middleware.ts';
import { TenantAuthorizationError } from './db.ts';
import { TENANT_OPERATION_ROLES } from './auth/tenantRoles.ts';
import {
  createPurchaseOrderDraft, listPurchaseOrders, transitionPurchaseOrder,
  type CreatePurchaseOrderInput,
} from './purchaseOrderService.ts';

export const purchaseOrderRouter = Router();
purchaseOrderRouter.use(requireSession,requireTenantAccess);

function context(req: AuthenticatedRequest) {
  return { principal:req.auth, tenant:req.tenantAccess };
}
function statusFor(error:unknown,fallback:number) {
  return error instanceof TenantAuthorizationError ? error.statusCode : fallback;
}

purchaseOrderRouter.get('/orders',async(req,res)=>{
  const {principal,tenant}=context(req as AuthenticatedRequest);
  if(!principal||!tenant){res.status(403).json({error:'Tenant access is required.'});return;}
  try{res.json({orders:await listPurchaseOrders(principal,tenant.tenantId)});}
  catch(error){res.status(statusFor(error,503)).json({error:'Unable to load purchase orders.'});}
});

purchaseOrderRouter.post('/orders',requireTenantRoles(...TENANT_OPERATION_ROLES.purchaseOrderCreate),async(req,res)=>{
  const {principal,tenant}=context(req as AuthenticatedRequest);
  if(!principal||!tenant){res.status(403).json({error:'Tenant access is required.'});return;}
  const body=req.body as Partial<CreatePurchaseOrderInput>|undefined;
  if(!body||!Array.isArray(body.lines)){res.status(400).json({error:'Purchase order lines are required.'});return;}
  try{
    const result=await createPurchaseOrderDraft(principal,tenant.tenantId,{
      poNumber:String(body.poNumber??''),
      supplierId:String(body.supplierId??''),
      warehouseId:String(body.warehouseId??''),
      currency:body.currency,
      costPolicy:body.costPolicy,
      sourceType:body.sourceType,
      importFileName:body.importFileName,
      expectedDate:body.expectedDate,
      note:body.note,
      idempotencyKey:String(body.idempotencyKey??''),
      lines:body.lines,
    });
    res.status(result.replayed?200:201).json(result);
  }catch(error){res.status(statusFor(error,400)).json({error:'Unable to create purchase order. Check the submitted fields and try again.'});}
});

purchaseOrderRouter.post('/orders/:orderId/submit',requireTenantRoles(...TENANT_OPERATION_ROLES.purchaseOrderSubmit),async(req,res)=>{
  const {principal,tenant}=context(req as AuthenticatedRequest);
  if(!principal||!tenant){res.status(403).json({error:'Tenant access is required.'});return;}
  try{res.json(await transitionPurchaseOrder(principal,tenant.tenantId,req.params.orderId,'submit',String(req.body?.comment??'')));}
  catch(error){res.status(statusFor(error,409)).json({error:'Purchase order transition could not be completed. Refresh the order and verify its current status.'});}
});

purchaseOrderRouter.post('/orders/:orderId/approve',requireTenantRoles(...TENANT_OPERATION_ROLES.purchaseOrderCheck),async(req,res)=>{
  const {principal,tenant}=context(req as AuthenticatedRequest);
  if(!principal||!tenant){res.status(403).json({error:'Tenant access is required.'});return;}
  try{res.json(await transitionPurchaseOrder(principal,tenant.tenantId,req.params.orderId,'approve',String(req.body?.comment??'')));}
  catch(error){res.status(statusFor(error,409)).json({error:messageFor(error)});}
});

purchaseOrderRouter.post('/orders/:orderId/reject',requireTenantRoles(...TENANT_OPERATION_ROLES.purchaseOrderCheck),async(req,res)=>{
  const {principal,tenant}=context(req as AuthenticatedRequest);
  if(!principal||!tenant){res.status(403).json({error:'Tenant access is required.'});return;}
  try{res.json(await transitionPurchaseOrder(principal,tenant.tenantId,req.params.orderId,'reject',String(req.body?.comment??'')));}
  catch(error){res.status(statusFor(error,409)).json({error:messageFor(error)});}
});

purchaseOrderRouter.post('/orders/:orderId/return',requireTenantRoles(...TENANT_OPERATION_ROLES.purchaseOrderSubmit),async(req,res)=>{
  const {principal,tenant}=context(req as AuthenticatedRequest);
  if(!principal||!tenant){res.status(403).json({error:'Tenant access is required.'});return;}
  try{res.json(await transitionPurchaseOrder(principal,tenant.tenantId,req.params.orderId,'return',String(req.body?.comment??'')));}
  catch(error){res.status(statusFor(error,409)).json({error:messageFor(error)});}
});
