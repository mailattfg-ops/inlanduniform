function parseAndFormatRackSlot({ rack_no, rack_section, rack_layer, rack_slot } = {}) {
  if (rack_slot && !rack_no && !rack_section && !rack_layer) {
    const m = String(rack_slot).trim().toUpperCase().match(/^(\d+)([A-Z]+)([123])$/);
    if (m) {
      return {
        rack_no: parseInt(m[1], 10),
        rack_section: m[2],
        rack_layer: parseInt(m[3], 10),
        rack_slot: `${parseInt(m[1], 10)}${m[2]}${parseInt(m[3], 10)}`,
      };
    }
    return null;
  }

  const rNo = parseInt(rack_no, 10);
  const rSec = String(rack_section || '').trim().toUpperCase();
  const rLay = parseInt(rack_layer, 10);

  if (Number.isNaN(rNo) || rNo < 1) return null;
  if (!/^[A-Z]+$/.test(rSec)) return null;
  if (![1, 2, 3].includes(rLay)) return null;

  return {
    rack_no: rNo,
    rack_section: rSec,
    rack_layer: rLay,
    rack_slot: `${rNo}${rSec}${rLay}`,
  };
}

module.exports = { parseAndFormatRackSlot };
