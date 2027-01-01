/** Recipe quantities are consumed directly from inventory until unit conversion is modelled. */
export function assertRecipeUnitMatchesStockUnit(recipeUnit: string, stockUnit: string): void {
  const recipe = String(recipeUnit ?? '').trim().toUpperCase();
  const stock = String(stockUnit ?? '').trim().toUpperCase();
  if (!recipe || !stock || recipe !== stock) {
    throw new Error('Recipe ingredient unit must match the product stock unit.');
  }
}
