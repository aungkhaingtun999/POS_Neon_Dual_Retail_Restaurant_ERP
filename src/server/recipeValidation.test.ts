import test from 'node:test';
import assert from 'node:assert/strict';
import { assertRecipeUnitMatchesStockUnit } from './recipeValidation.ts';

test('accepts matching recipe and stock units regardless of case or whitespace', () => {
  assert.doesNotThrow(() => assertRecipeUnitMatchesStockUnit(' pcs ', 'PCS'));
  assert.doesNotThrow(() => assertRecipeUnitMatchesStockUnit('KG', 'kg'));
});

test('rejects mismatched or blank recipe and stock units', () => {
  assert.throws(() => assertRecipeUnitMatchesStockUnit('BOX', 'PCS'), /must match/);
  assert.throws(() => assertRecipeUnitMatchesStockUnit('', 'PCS'), /must match/);
  assert.throws(() => assertRecipeUnitMatchesStockUnit('PCS', ' '), /must match/);
});
