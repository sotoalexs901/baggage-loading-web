// Gate scans are independent of Counter receiving. Only a closed Counter
// supplies a baseline for the operational total.
export function manifestFields(counterTags, gateTags) {
  const gate = [...new Set(gateTags)];
  const fields = { gateLastMinuteTags: gate, gateLastMinuteCount: gate.length };
  if (Array.isArray(counterTags)) {
    const tags = [...new Set([...counterTags, ...gate])];
    fields.operationalTags = tags;
    fields.operationalExpectedBagCount = tags.length;
  }
  return fields;
}

export function matchesLoad(flight, loaded) {
  const tags = flight?.operationalTags;
  if (!flight?.counterReceivingClosed || !Array.isArray(tags)) return false;
  const scans = new Set(loaded);
  return tags.length === flight.operationalExpectedBagCount &&
    scans.size === tags.length && tags.every(tag => scans.has(tag));
}
