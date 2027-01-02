import { createHash, randomUUID } from 'node:crypto';
import type { AuthorizationPrincipal } from './auth/authorizationPrincipal.ts';
import { withAuthorizedTenantTransaction } from './db.ts';
import { roundMoneyHalfUp } from './money.ts';
import { validateStockQuantity } from './quantity.ts';

export interface PurchaseOrderLineInput {
  productId?: string | null;
  sku: string;
  barcode?: string | null;
  productName: string;
  unit?: string;
  orderedQty: number;
  unitCostOrdered: number;
  receivedQty?: number;
  unitCostReceived?: number;
  isExtraItem?: boolean;
  varianceReason?: string;
  varianceNote?: string | null;
  batchNo?: string | null;
  expiryDate?: string | null;
}

export interface CreatePurchaseOrderInput {
  poNumber: string;
  supplierId: string;
  warehouseId: string;
  currency?: string;
  costPolicy?: 'last_cost' | 'wac';
  sourceType?: 'manual' | 'bulk_import';
  importFileName?: string | null;
  expectedDate?: string | null;
  note?: string | null;
  idempotencyKey: string;
  lines: PurchaseOrderLineInput[];
}

const varianceReasons = new Set([
  'none','short_delivery','over_delivery','damaged','bonus_foc',
  'wrong_item','price_change','extra_item','other',
]);

function cleanText(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string') throw new Error(`${field} is required.`);
  const result = value.trim();
  if (!result || result.length > max) throw new Error(`${field} is invalid.`);
  return result;
}

function normalizeLines(lines: PurchaseOrderLineInput[]) {
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > 200) {
    throw new Error('A purchase order must contain between 1 and 200 lines.');
  }
  return lines.map((line) => {
    const sku = cleanText(line.sku, 100, 'SKU');
    const productName = cleanText(line.productName, 160, 'Product name');
    const orderedQty = Number(line.orderedQty);
    if (!Number.isFinite(orderedQty) || orderedQty < 0 || (orderedQty > 0 && validateStockQuantity(orderedQty, 'ordered quantity') !== orderedQty)) throw new Error('Invalid ordered quantity.');
    const unitCostOrdered = roundMoneyHalfUp(line.unitCostOrdered, 'ordered unit cost');
    if (unitCostOrdered < 0) throw new Error('Ordered unit cost cannot be negative.');
    const receivedQty = Number(line.receivedQty ?? orderedQty);
    if (!Number.isFinite(receivedQty) || receivedQty < 0 || (receivedQty > 0 && validateStockQuantity(receivedQty, 'received quantity') !== receivedQty)) throw new Error('Invalid received quantity.');
    const unitCostReceived = roundMoneyHalfUp(line.unitCostReceived ?? unitCostOrdered, 'received unit cost');
    const isExtraItem = Boolean(line.isExtraItem);
    const varianceReason = line.varianceReason ?? (isExtraItem ? 'extra_item' : 'none');
    if (!varianceReasons.has(varianceReason)) throw new Error('Unsupported variance reason.');
    if ((receivedQty !== orderedQty || isExtraItem) && varianceReason === 'none') {
      throw new Error('A variance reason is required when received and ordered quantities differ.');
    }
    const varianceNote = line.varianceNote?.trim() || null;
    if (varianceReason === 'other' && !varianceNote) throw new Error('A note is required for an other variance.');
    const expiryDate = line.expiryDate || null;
    if (expiryDate && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) throw new Error('Expiry date must use YYYY-MM-DD.');
    return {
      productId: line.productId || null, sku, barcode: line.barcode?.trim() || null,
      productName, unit: (line.unit || 'PCS').trim().slice(0, 24),
      orderedQty, unitCostOrdered, receivedQty, unitCostReceived,
      isExtraItem, varianceReason, varianceNote,
      batchNo: line.batchNo?.trim() || null, expiryDate,
    };
  });
}

async function audit(client: any, tenantId: string, po: any, action: string,
  fromStatus: string | null, toStatus: string, actor: AuthorizationPrincipal, comment?: string) {
  await client.query(
    `INSERT INTO public.po_audit_logs
      (id,tenant_id,po_id,po_number,action,from_status,to_status,actor_id,actor_name,actor_email,comment)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [randomUUID(),tenantId,po.id,po.po_number,action,fromStatus,toStatus,
      actor.userId,actor.email.slice(0,120),actor.email.slice(0,120),comment?.trim().slice(0,300) ?? null],
  );
}

export async function listPurchaseOrders(principal: AuthorizationPrincipal, tenantId: string) {
  return withAuthorizedTenantTransaction(principal,tenantId,'purchaseOrderRead',async(client)=>{
    const result=await client.query(
      `SELECT p.id,p.po_number AS "poNumber",p.supplier_id AS "supplierId",
              p.supplier_name AS "supplierName",p.warehouse_id AS "warehouseId",
              p.warehouse_name AS "warehouseName",p.status,p.cost_policy AS "costPolicy",
              p.source_type AS "sourceType",p.currency,p.ordered_total::text AS "orderedTotal",
              p.received_total::text AS "receivedTotal",p.revision,p.has_variance AS "hasVariance",
              p.expected_date AS "expectedDate",p.created_at AS "createdAt",p.updated_at AS "updatedAt",
              count(i.id)::int AS "lineCount"
         FROM public.purchase_orders p
         LEFT JOIN public.purchase_order_items i ON i.tenant_id=p.tenant_id AND i.po_id=p.id
        WHERE p.tenant_id=$1
        GROUP BY p.id ORDER BY p.created_at DESC,p.id DESC LIMIT 200`,[tenantId]);
    return result.rows;
  });
}

export async function createPurchaseOrderDraft(
  principal: AuthorizationPrincipal, tenantId: string, input: CreatePurchaseOrderInput,
) {
  const poNumber=cleanText(input.poNumber,48,'PO number');
  const supplierId=cleanText(input.supplierId,128,'Supplier');
  const warehouseId=cleanText(input.warehouseId,128,'Warehouse');
  const idempotencyKey=cleanText(input.idempotencyKey,160,'Idempotency key');
  const currency=(input.currency ?? 'MMK').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Currency must be a three-letter code.');
  const lines=normalizeLines(input.lines);
  const orderedTotal=roundMoneyHalfUp(lines.reduce((sum,line)=>sum+line.orderedQty*line.unitCostOrdered,0),'ordered total');
  const receivedTotal=roundMoneyHalfUp(lines.reduce((sum,line)=>sum+line.receivedQty*line.unitCostReceived,0),'received total');
  const fingerprint=createHash('sha256').update(JSON.stringify({poNumber,supplierId,warehouseId,currency,costPolicy:input.costPolicy??'wac',sourceType:input.sourceType??'manual',importFileName:input.importFileName??null,expectedDate:input.expectedDate??null,note:input.note??null,lines})).digest('hex');
  return withAuthorizedTenantTransaction(principal,tenantId,'purchaseOrderCreate',async(client)=>{
    const replay=await client.query(
      'SELECT id,po_number,request_fingerprint FROM public.purchase_orders WHERE tenant_id=$1 AND idempotency_key=$2',
      [tenantId,idempotencyKey]);
    if(replay.rowCount){
      const row=replay.rows[0];
      if(row.po_number!==poNumber || row.request_fingerprint!==fingerprint) throw new Error('Idempotency key was already used for a different purchase order payload.');
      return {id:row.id,poNumber:row.po_number,replayed:true};
    }
    const supplier=await client.query('SELECT id,name FROM public.suppliers WHERE tenant_id=$1 AND id=$2 AND is_active=true',[tenantId,supplierId]);
    if(!supplier.rowCount) throw new Error('Active supplier was not found.');
    const warehouse=await client.query('SELECT id,name FROM public.warehouses WHERE tenant_id=$1 AND id=$2 AND is_active=true',[tenantId,warehouseId]);
    if(!warehouse.rowCount) throw new Error('Active warehouse was not found.');
    for(const line of lines){
      if(line.productId){
        const product=await client.query('SELECT id FROM public.products WHERE tenant_id=$1 AND id=$2 AND is_active=true',[tenantId,line.productId]);
        if(!product.rowCount) throw new Error('A purchase order product is unavailable.');
      }
    }
    const id=randomUUID();
    await client.query(
      `INSERT INTO public.purchase_orders
       (id,tenant_id,po_number,supplier_id,supplier_name,warehouse_id,warehouse_name,status,
        cost_policy,source_type,import_file_name,expected_date,note,currency,ordered_total,
        received_total,maker_id,maker_name,maker_email,idempotency_key,request_fingerprint)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'draft',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
      [id,tenantId,poNumber,supplierId,supplier.rows[0].name,warehouseId,warehouse.rows[0].name,
       input.costPolicy ?? 'wac',input.sourceType ?? 'manual',input.importFileName?.slice(0,160) ?? null,
       input.expectedDate ?? null,input.note?.trim().slice(0,300) ?? null,currency,orderedTotal,
       receivedTotal,principal.userId,principal.email.slice(0,120),principal.email,idempotencyKey,fingerprint]);
    for(const line of lines){
      await client.query(
        `INSERT INTO public.purchase_order_items
         (id,tenant_id,po_id,product_id,sku,barcode,product_name,unit,is_extra_item,
          ordered_qty,unit_cost_ordered,received_qty,unit_cost_received,variance_reason,
          variance_note,batch_no,expiry_date)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [randomUUID(),tenantId,id,line.productId,line.sku,line.barcode,line.productName,line.unit,
         line.isExtraItem,line.orderedQty,line.unitCostOrdered,line.receivedQty,line.unitCostReceived,
         line.varianceReason,line.varianceNote,line.batchNo,line.expiryDate]);
    }
    await audit(client,tenantId,{id,po_number:poNumber},input.sourceType==='bulk_import'?'IMPORTED_DRAFT':'CREATED',null,'draft',principal,'Created draft; inventory was not changed.');
    return {id,poNumber,replayed:false};
  });
}

export async function transitionPurchaseOrder(
  principal: AuthorizationPrincipal,tenantId:string,poId:string,
  action:'submit'|'approve'|'reject'|'return',comment?:string,
) {
  return withAuthorizedTenantTransaction(principal,tenantId,
    action==='submit'||action==='return'?'purchaseOrderSubmit':'purchaseOrderCheck',
    async(client)=>{
      const result=await client.query('SELECT * FROM public.purchase_orders WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,poId]);
      const po=result.rows[0];
      if(!po) throw new Error('Purchase order was not found.');
      let next:string, auditAction:string;
      if(action==='submit'){
        if(!['draft','rejected'].includes(po.status)) throw new Error('Only draft or rejected orders can be submitted.');
        next='pending_checker'; auditAction='SUBMITTED_FOR_CHECK';
      }else if(action==='return'){
        if(po.status!=='pending_checker') throw new Error('Only pending orders can be returned.');
        next='draft'; auditAction='RETURNED_TO_DRAFT';
      }else{
        if(po.status!=='pending_checker') throw new Error('Only pending orders can be checked.');
        if(po.maker_id===principal.userId) throw new Error('Maker and checker must be different users.');
        next=action==='approve'?'approved':'rejected';
        auditAction=action==='approve'?'APPROVED':'REJECTED';
      }
      await client.query(
        `UPDATE public.purchase_orders SET status=$3,
          checker_id=CASE WHEN $3 IN ('approved','rejected') THEN $4 ELSE checker_id END,
          checker_name=CASE WHEN $3 IN ('approved','rejected') THEN $5 ELSE checker_name END,
          checker_email=CASE WHEN $3 IN ('approved','rejected') THEN $6 ELSE checker_email END,
          checked_at=CASE WHEN $3 IN ('approved','rejected') THEN now() ELSE checked_at END,
          checker_comment=CASE WHEN $3 IN ('approved','rejected') THEN $7 ELSE checker_comment END,
          revision=revision+1,version=version+1,updated_at=now()
         WHERE tenant_id=$1 AND id=$2`,
        [tenantId,poId,next,principal.userId,principal.email,principal.email,comment?.trim().slice(0,300)??null]);
      await audit(client,tenantId,po,auditAction,po.status,next,principal,comment);
      return {id:poId,status:next};
    });
}
