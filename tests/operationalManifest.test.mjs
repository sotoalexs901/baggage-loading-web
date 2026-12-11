import test from "node:test";
import assert from "node:assert/strict";
import { manifestFields, matchesLoad } from "../src/utils/operationalManifest.js";

const a = "0012345678", b = "0012345679", c = "0012345680";
const closed = {counterReceivingClosed:true, ...manifestFields([a,b], [b,c])};

test("Gate cannot set a final total before Counter closes", () => {
  assert.equal(manifestFields(null, [c]).operationalExpectedBagCount, undefined);
});
test("pre-close Gate plus Counter and verified Bingo count once", () => {
  assert.deepEqual(closed.operationalTags, [a,b,c]);
  assert.equal(closed.operationalExpectedBagCount, 3);
});
test("late and repeated scans count once", () => {
  assert.equal(manifestFields([a,b], [b,c,c]).operationalExpectedBagCount, 3);
});
test("removing Gate overlap preserves Counter", () => {
  assert.deepEqual(manifestFields([a,b], [c]).operationalTags, [a,b,c]);
});
test("open and reopened Counter block completion", () => {
  assert.equal(matchesLoad({...closed, counterReceivingClosed:false}, [a,b,c]), false);
});
test("equal counts with different tags block completion", () => {
  assert.equal(matchesLoad(closed, [a,b,"0012345681"]), false);
});
test("a missing or extra tag blocks loading", () => {
  assert.equal(matchesLoad(closed, [a,b]), false);
  assert.equal(matchesLoad(closed, [a,b,c,"0012345681"]), false);
});
test("all expected tags load in any order", () => {
  assert.equal(matchesLoad(closed, [c,b,a]), true);
});
