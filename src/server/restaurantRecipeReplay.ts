export interface RestaurantRecipeReplayInput {
  yieldQuantity: number | string;
  instructions: string | null;
  ingredients: Array<{
    ingredientProductId?: string;
    ingredient_product_id?: string;
    quantity?: number | string;
    qty?: number | string;
    unit: string;
  }>;
}

function normalizeQuantity(value: number | string | undefined): string {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 'invalid';
  return String(parsed);
}

function normalizeIngredients(input: RestaurantRecipeReplayInput) {
  return input.ingredients.map((ingredient) => ({
    productId: ingredient.ingredientProductId ?? ingredient.ingredient_product_id ?? '',
    quantity: normalizeQuantity(ingredient.quantity ?? ingredient.qty),
    unit: ingredient.unit.trim().toUpperCase(),
  })).sort((a, b) => a.productId.localeCompare(b.productId));
}

/** Compare recipe semantics without depending on ingredient row UUIDs or order. */
export function isSameRestaurantRecipeRequest(
  saved: RestaurantRecipeReplayInput,
  requested: RestaurantRecipeReplayInput,
): boolean {
  return normalizeQuantity(saved.yieldQuantity) === normalizeQuantity(requested.yieldQuantity)
    && (saved.instructions ?? null) === (requested.instructions ?? null)
    && JSON.stringify(normalizeIngredients(saved)) === JSON.stringify(normalizeIngredients(requested));
}
