/** Convert a validated numeric(18,3)-compatible quantity into exact thousandths. */
function toThousandths(value: number | string, field: string): bigint {
  const raw = String(value).trim();
  const match = raw.match(/^(\\d+)(?:\\.(\\d{0,3}))?$/);
  if (!match) throw new Error(`Invalid ${field}; expected at most three decimal places.`);
  return BigInt(match[1]) * 1000n + BigInt((match[2] ?? '').padEnd(3, '0') || '0');
}

/**
 * Calculate recipe ingredient consumption at the inventory's numeric(18,3)
 * precision using exact integer arithmetic and PostgreSQL-compatible half-up
 * rounding for positive quantities.
 */
export function calculateRecipeConsumptionQuantity(
  ingredientQuantity: number | string,
  menuQuantity: number | string,
  yieldQuantity: number | string,
): number {
  const ingredient = toThousandths(ingredientQuantity, 'ingredient quantity');
  const menu = toThousandths(menuQuantity, 'menu quantity');
  const yieldValue = toThousandths(yieldQuantity, 'recipe yield');
  if (ingredient <= 0n || menu <= 0n || yieldValue <= 0n) {
    throw new Error('Recipe consumption quantities must be positive.');
  }
  const numerator = ingredient * menu;
  let rounded = numerator / yieldValue;
  const remainder = numerator % yieldValue;
  if (remainder * 2n >= yieldValue) rounded += 1n;
  if (rounded <= 0n) throw new Error('Recipe consumption is below the inventory precision of 0.001.');
  return Number(rounded) / 1000;
}

/** Recipe quantities are consumed directly from inventory until unit conversion is modelled. */
export function assertRecipeUnitMatchesStockUnit(recipeUnit: string, stockUnit: string): void {
  const recipe = String(recipeUnit ?? '').trim().toUpperCase();
  const stock = String(stockUnit ?? '').trim().toUpperCase();
  if (!recipe || !stock || recipe !== stock) {
    throw new Error('Recipe ingredient unit must match the product stock unit.');
  }
}
