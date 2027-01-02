import test from 'node:test';
import assert from 'node:assert/strict';
import { assertRecipeUnitMatchesStockUnit, calculateRecipeConsumptionQuantity } from './recipeValidation.ts';

test('accepts matching recipe and stock units regardless of case or whitespace', () => {
  assert.doesNotThrow(() => assertRecipeUnitMatchesStockUnit(' pcs ', 'PCS'));
  assert.doesNotThrow(() => assertRecipeUnitMatchesStockUnit('KG', 'kg'));
});

test('rejects mismatched or blank recipe and stock units', () => {
  assert.throws(() => assertRecipeUnitMatchesStockUnit('BOX', 'PCS'), /must match/);
  assert.throws(() => assertRecipeUnitMatchesStockUnit('', 'PCS'), /must match/);
  assert.throws(() => assertRecipeUnitMatchesStockUnit('PCS', ' '), /must match/);
});

test('calculates recipe consumption at exact three-decimal inventory precision', () => {
  assert.equal(calculateRecipeConsumptionQuantity('1.000', '1.000', '3.000'), 0.333);
  assert.equal(calculateRecipeConsumptionQuantity('1.000', '1.000', '6.000'), 0.167);
  assert.equal(calculateRecipeConsumptionQuantity('1.000', '1.000', '2.000'), 0.5);
  assert.equal(calculateRecipeConsumptionQuantity('0.001', '1.000', '2.000'), 0.001);
});

test('rejects recipe consumption that rounds below the inventory precision', () => {
  assert.throws(() => calculateRecipeConsumptionQuantity('0.001', '1.000', '3.000'), /below the inventory precision/);
});

test('rejects invalid recipe quantity precision and zero yield', () => {
  assert.throws(() => calculateRecipeConsumptionQuantity('1.0001', '1.000', '2.000'), /three decimal places/);
  assert.throws(() => calculateRecipeConsumptionQuantity('1.000', '1.000', '0.000'), /must be positive/);
});
