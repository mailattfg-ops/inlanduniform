/**
 * Item ids for the 3-tier stock tables (inventory_balances, stock_transfer_items).
 *
 * products.id is numeric; fabrics.id and trims.id are UUIDs. Migration
 * 20261226_inventory_balances_text_item_ids.sql changes fabric_id / trim_id to TEXT so the
 * real UUID can be stored. Until that migration runs, those columns are BIGINT and a UUID is
 * rejected; isIdTypeError() lets callers fall back to matching by item name.
 */

const isNumericId = (v) => v !== undefined && v !== null && /^\d+$/.test(String(v).trim());

/** Column that holds the item's id for a tier item type. */
function tierIdColumn(tierType) {
  return tierType === 'fabric' ? 'fabric_id' : tierType === 'trim' ? 'trim_id' : 'product_id';
}

/** Value to store/match in that column: numeric for products, the id as text for fabrics/trims. */
function tierIdValue(tierType, id) {
  if (id === undefined || id === null || String(id).trim() === '') return null;
  if (tierType === 'fabric' || tierType === 'trim') return String(id).trim();
  return isNumericId(id) ? Number(id) : null;
}

/** True when Postgres rejected a UUID for a still-BIGINT id column (migration not run yet). */
function isIdTypeError(err) {
  if (!err) return false;
  return err.code === '22P02' || /invalid input syntax for type bigint/i.test(err.message || '');
}

module.exports = { isNumericId, tierIdColumn, tierIdValue, isIdTypeError };
