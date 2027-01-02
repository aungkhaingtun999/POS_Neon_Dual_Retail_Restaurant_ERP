import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { withAuthorizedTenantTransaction } from './db.ts';
import type { AuthorizationPrincipal } from './auth/authorizationPrincipal.ts';
import { assertRecipeUnitMatchesStockUnit, calculateRecipeConsumptionQuantity } from './recipeValidation.ts';
import { validateStockQuantity } from './quantity.ts';
import { isSameRestaurantRecipeRequest } from './restaurantRecipeReplay.ts';

export interface RecipeIngredientInput {
  ingredientProductId: string;
  quantity: number;
  unit: string;
}

/** Create or replace a menu item's recipe atomically. */
export async function saveRestaurantRecipe(
  principal: AuthorizationPrincipal,
  verifiedTenantId: string,
  input: { menuProductId: string; yieldQuantity: number; instructions?: string | null; ingredients: RecipeIngredientInput[] },
): Promise<{ recipeId: string; ingredientCount: number }> {
  if (!verifiedTenantId) throw new Error('Verified tenant context is required.');
  if (!input.menuProductId || !Array.isArray(input.ingredients) || !input.ingredients.length) {
    throw new Error('A menu product, positive recipe yield and ingredients are required.');
  }
  const yieldQuantity = validateStockQuantity(input.yieldQuantity, 'recipe yield quantity');
  const ingredients = input.ingredients.map((ingredient) => ({
    ...ingredient,
    quantity: validateStockQuantity(ingredient.quantity, 'recipe ingredient quantity'),
  }));
  const seen = new Set<string>();
  for (const ingredient of ingredients) {
    if (!ingredient.ingredientProductId || !Number.isFinite(ingredient.quantity) || ingredient.quantity <= 0 || !ingredient.unit?.trim()) {
      throw new Error('Invalid recipe ingredient.');
    }
    if (seen.has(ingredient.ingredientProductId)) throw new Error('Duplicate ingredient product in recipe.');
    seen.add(ingredient.ingredientProductId);
  }

  return withAuthorizedTenantTransaction(principal, verifiedTenantId, 'restaurantRecipeSave', async (client) => {
    // Lock the complete parent + ingredient product set in one stable global
    // order. Settlement locks all ingredient products in this same order before
    // recipe/FIFO rows; input order must never determine product lock order.
    const productIds = [...new Set([input.menuProductId, ...ingredients.map(item => item.ingredientProductId)])].sort();
    const productsResult = await client.query(
      'SELECT id, item_type, unit, is_active FROM public.products WHERE tenant_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE',
      [verifiedTenantId, productIds],
    );
    const productsById = new Map(productsResult.rows.map(product => [product.id, product]));
    const menu = productsById.get(input.menuProductId);
    if (!menu || !menu.is_active || !['menu', 'both'].includes(menu.item_type)) {
      throw new Error('Recipe parent must be an active menu product.');
    }

    for (const ingredient of ingredients) {
      const product = productsById.get(ingredient.ingredientProductId);
      if (!product || !product.is_active || !['ingredient', 'both'].includes(product.item_type)) {
        throw new Error('Recipe ingredient must be an active ingredient product in this tenant.');
      }
      // Recipe quantities are consumed directly from inventory; until an explicit
      // unit-conversion model exists, require the recipe and stock base units to match.
      assertRecipeUnitMatchesStockUnit(ingredient.unit, product.unit);
    }

    const current = await client.query(
      'SELECT id, yield_qty::text, instructions FROM public.recipes WHERE tenant_id = $1 AND menu_product_id = $2 FOR UPDATE',
      [verifiedTenantId, input.menuProductId],
    );
    let recipeId: string;
    if (current.rows[0]) {
      recipeId = current.rows[0].id;
      const savedIngredients = await client.query(
        'SELECT ingredient_product_id, qty::text, unit FROM public.recipe_ingredients WHERE tenant_id = $1 AND recipe_id = $2 ORDER BY ingredient_product_id',
        [verifiedTenantId, recipeId],
      );
      if (isSameRestaurantRecipeRequest(
        { yieldQuantity: current.rows[0].yield_qty, instructions: current.rows[0].instructions, ingredients: savedIngredients.rows },
        { yieldQuantity, instructions: input.instructions ?? null, ingredients },
      )) {
        return { recipeId, ingredientCount: ingredients.length };
      }
      await client.query(
        'UPDATE public.recipes SET yield_qty = $3, instructions = $4, is_active = true WHERE tenant_id = $1 AND id = $2',
        [verifiedTenantId, recipeId, yieldQuantity, input.instructions ?? null],
      );
      await client.query('DELETE FROM public.recipe_ingredients WHERE tenant_id = $1 AND recipe_id = $2', [verifiedTenantId, recipeId]);
    } else {
      recipeId = randomUUID();
      await client.query(
        'INSERT INTO public.recipes (id, tenant_id, menu_product_id, yield_qty, instructions) VALUES ($1,$2,$3,$4,$5)',
        [recipeId, verifiedTenantId, input.menuProductId, yieldQuantity, input.instructions ?? null],
      );
    }
    // Persist the validated canonical list, not the raw caller payload.
    // This keeps the exact validated quantities and normalized units aligned
    // with the replay comparison and the ingredient rows written to PostgreSQL.
    for (const ingredient of ingredients) {
      await client.query(
        'INSERT INTO public.recipe_ingredients (id, tenant_id, recipe_id, ingredient_product_id, qty, unit) VALUES ($1,$2,$3,$4,$5,$6)',
        [randomUUID(), verifiedTenantId, recipeId, ingredient.ingredientProductId, ingredient.quantity, ingredient.unit.trim()],
      );
    }
    return { recipeId, ingredientCount: ingredients.length };
  });
}

/**
 * FIFO ingredient deduction helper. Caller must invoke inside the same transaction
 * that records restaurant settlement. The reference key must be unique per settled order.
 */
export async function consumeRestaurantRecipeIngredientsInTransaction(
  client: PoolClient,
  verifiedTenantId: string,
  menuProductId: string,
  menuQuantity: number,
  warehouseId: string,
  referenceKey: string,
): Promise<Array<{ ingredientProductId: string; quantity: number; unitCost: number }>> {
  if (!verifiedTenantId || !menuProductId || !warehouseId || !referenceKey || !Number.isFinite(menuQuantity) || menuQuantity <= 0) {
    throw new Error('Invalid recipe consumption context.');
  }
  const recipeResult = await client.query(
    'SELECT id, yield_qty FROM public.recipes WHERE tenant_id = $1 AND menu_product_id = $2 AND is_active = true FOR SHARE',
    [verifiedTenantId, menuProductId],
  );
  const recipe = recipeResult.rows[0];
  if (!recipe) return [];

  const ingredients = await client.query(
    'SELECT ri.ingredient_product_id, ri.qty, ri.unit AS recipe_unit, p.name, p.unit AS stock_unit, p.track_stock FROM public.recipe_ingredients ri JOIN public.products p ON p.tenant_id = ri.tenant_id AND p.id = ri.ingredient_product_id WHERE ri.tenant_id = $1 AND ri.recipe_id = $2 ORDER BY ri.ingredient_product_id FOR SHARE OF p',
    [verifiedTenantId, recipe.id],
  );
  if (!ingredients.rows.length) throw new Error('Active recipe has no ingredients.');

  const consumed: Array<{ ingredientProductId: string; quantity: number; unitCost: number }> = [];
  for (const [index, ingredient] of ingredients.rows.entries()) {
    assertRecipeUnitMatchesStockUnit(ingredient.recipe_unit, ingredient.stock_unit);
    if (!ingredient.track_stock) continue;
    const required = calculateRecipeConsumptionQuantity(ingredient.qty, menuQuantity, recipe.yield_qty);
    let remaining = required;
    let cost = 0;
    const batches = await client.query(
      'SELECT id, remaining_qty, unit_cost FROM public.inventory_batches WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3 AND remaining_qty > 0 ORDER BY received_at, id FOR UPDATE',
      [verifiedTenantId, ingredient.ingredient_product_id, warehouseId],
    );
    // Verify exact batch/balance agreement before consuming recipe ingredients.
    const consistency = await client.query(
      `SELECT b.quantity = COALESCE((
         SELECT SUM(ib.remaining_qty)
           FROM public.inventory_batches ib
          WHERE ib.tenant_id = b.tenant_id
            AND ib.product_id = b.product_id
            AND ib.warehouse_id = b.warehouse_id
       ), 0) AS consistent
         FROM public.inventory_balances b
        WHERE b.tenant_id = $1 AND b.product_id = $2 AND b.warehouse_id = $3
        FOR UPDATE`,
      [verifiedTenantId, ingredient.ingredient_product_id, warehouseId],
    );
    if (!consistency.rowCount) throw new Error(`Ingredient balance missing: ${ingredient.name}.`);
    if (!consistency.rows[0].consistent) {
      throw new Error(`Ingredient batch total does not match the balance: ${ingredient.name}.`);
    }
    for (const batch of batches.rows) {
      if (remaining <= 0) break;
      const take = Math.min(Number(batch.remaining_qty), remaining);
      if (take <= 0) continue;
      await client.query(
        'UPDATE public.inventory_batches SET remaining_qty = remaining_qty - $3 WHERE tenant_id = $1 AND id = $2',
        [verifiedTenantId, batch.id, take],
      );
      cost += take * Number(batch.unit_cost);
      remaining -= take;
    }
    if (remaining > 0.000001) throw new Error(`Insufficient ingredient stock: ${ingredient.name}.`);
    const balance = await client.query(
      'UPDATE public.inventory_balances SET quantity = quantity - $3, updated_at = now() WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $4 AND quantity >= $3',
      [verifiedTenantId, ingredient.ingredient_product_id, required, warehouseId],
    );
    if (balance.rowCount !== 1) throw new Error(`Ingredient balance missing or insufficient: ${ingredient.name}.`);
    const averageCost = cost / required;
    await client.query(
      "INSERT INTO public.stock_movements (id, tenant_id, product_id, product_name, warehouse_id, movement_type, qty_change, unit_cost, ref_no, idempotency_key) VALUES ($1,$2,$3,$4,$5,'sale',$6,$7,$8,$9)",
      [randomUUID(), verifiedTenantId, ingredient.ingredient_product_id, ingredient.name, warehouseId, -required, averageCost, referenceKey, `restaurant-recipe:${referenceKey}:${index}:${ingredient.ingredient_product_id}`],
    );
    consumed.push({ ingredientProductId: ingredient.ingredient_product_id, quantity: required, unitCost: averageCost });
  }
  return consumed;
}

/** Standalone dry-run estimate; does not mutate inventory. */
export async function getRecipeConsumptionEstimate(
  principal: AuthorizationPrincipal,
  verifiedTenantId: string,
  menuProductId: string,
  menuQuantity: number,
): Promise<Array<{ ingredientProductId: string; quantity: number; unit: string }>> {
  if (!verifiedTenantId || !Number.isFinite(menuQuantity) || menuQuantity <= 0) throw new Error('Invalid estimate request.');
  return withAuthorizedTenantTransaction(principal, verifiedTenantId, 'restaurantRecipeEstimateRead', async (client) => {
    const result = await client.query(
      'SELECT ri.ingredient_product_id, ri.qty::text AS qty, r.yield_qty::text AS yield_qty, ri.unit FROM public.recipes r JOIN public.recipe_ingredients ri ON ri.tenant_id = r.tenant_id AND ri.recipe_id = r.id WHERE r.tenant_id = $1 AND r.menu_product_id = $2 AND r.is_active = true ORDER BY ri.ingredient_product_id',
      [verifiedTenantId, menuProductId],
    );
    return result.rows.map((row) => ({ ingredientProductId: row.ingredient_product_id, quantity: calculateRecipeConsumptionQuantity(row.qty, menuQuantity, row.yield_qty), unit: row.unit }));
  });
}
