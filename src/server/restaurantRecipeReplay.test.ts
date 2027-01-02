import test from 'node:test';
import assert from 'node:assert/strict';
import { isSameRestaurantRecipeRequest } from './restaurantRecipeReplay.ts';

const saved = {
  yieldQuantity: '2.000',
  instructions: 'Mix well',
  ingredients: [
    { ingredient_product_id: 'ingredient-rice', qty: '1.000', unit: 'kg' },
    { ingredient_product_id: 'ingredient-salt', qty: '0.010', unit: 'KG' },
  ],
};

const requested = {
  yieldQuantity: 2,
  instructions: 'Mix well',
  ingredients: [
    { ingredientProductId: 'ingredient-salt', quantity: 0.01, unit: ' kg ' },
    { ingredientProductId: 'ingredient-rice', quantity: 1, unit: 'KG' },
  ],
};

test('identical recipe retry ignores ingredient order, numeric formatting and unit case', () => {
  assert.equal(isSameRestaurantRecipeRequest(saved, requested), true);
});

test('recipe replay rejects a changed yield, instruction or ingredient quantity', () => {
  assert.equal(isSameRestaurantRecipeRequest(saved, { ...requested, yieldQuantity: 3 }), false);
  assert.equal(isSameRestaurantRecipeRequest(saved, { ...requested, instructions: 'Bake well' }), false);
  assert.equal(isSameRestaurantRecipeRequest(saved, {
    ...requested,
    ingredients: requested.ingredients.map((item) => item.ingredientProductId === 'ingredient-rice'
      ? { ...item, quantity: 1.5 }
      : item),
  }), false);
});

test('recipe replay rejects changed ingredient identity or unit', () => {
  assert.equal(isSameRestaurantRecipeRequest(saved, {
    ...requested,
    ingredients: requested.ingredients.map((item) => item.ingredientProductId === 'ingredient-rice'
      ? { ...item, ingredientProductId: 'ingredient-flour' }
      : item),
  }), false);
  assert.equal(isSameRestaurantRecipeRequest(saved, {
    ...requested,
    ingredients: requested.ingredients.map((item) => item.ingredientProductId === 'ingredient-rice'
      ? { ...item, unit: 'BOX' }
      : item),
  }), false);
});

test('recipe replay rejects a different ingredient count', () => {
  assert.equal(isSameRestaurantRecipeRequest(saved, {
    ...requested,
    ingredients: requested.ingredients.slice(0, 1),
  }), false);
});
