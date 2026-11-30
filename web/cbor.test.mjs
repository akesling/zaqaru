// Checks the host's side of the boundary's CBOR under Node:
// node --test web/cbor.test.mjs
//
// The vectors are the ones `crates/kernel/src/cbor.rs` tests the guest's side
// with, so the two translations are held to the same answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cborBytes, cborToRaw, text } from "./zaqaru.js";

const hex = (string) => Uint8Array.from(string.match(/../g).map((pair) => parseInt(pair, 16)));
const raw = (string) => text(cborToRaw(hex(string)));

test("bytes cross with the shortest length that holds them", () => {
  assert.deepEqual(cborBytes(hex("00ff")), hex("4200ff"));
  assert.deepEqual(cborBytes(new Uint8Array(24)).subarray(0, 2), hex("5818"));
  assert.deepEqual(cborBytes(new Uint8Array(256)).subarray(0, 3), hex("590100"));
  assert.deepEqual(cborToRaw(cborBytes(hex("00ff"))), hex("00ff"));
});

test("scalars become the stores' raw convention", () => {
  assert.equal(raw("626869"), "hi");
  assert.equal(raw("1b18ecd8ca524d3636"), "1796048714889770550");
  assert.equal(raw("20"), "-1");
  assert.equal(raw("3b7fffffffffffffff"), "-9223372036854775808");
  assert.equal(raw("f4"), "0");
  assert.equal(raw("f5"), "1");
  assert.equal(cborToRaw(hex("f6")), null);
  assert.equal(raw("f93e00"), "1.5");
});

test("a document becomes JSON text in the order it was written", () => {
  // {"a": 3, "b": 2, "bb": 1}, sorted as the guest writes it.
  assert.equal(raw("a361610361620262626201"), '{"a":3,"b":2,"bb":1}');
  // {"a": h'00ff'}: bytes inside a document are base64.
  assert.equal(raw("a161614200ff"), '{"a":"AP8="}');
  // [true, false, null, -3, {}]
  assert.equal(raw("85f5f4f622a0"), "[true,false,null,-3,{}]");
});

test("what the profile refuses is refused", () => {
  for (const [cbor, why] of [
    ["5fff", "indefinite bytes"],
    ["c100", "a tag"],
    ["a10102", "a non-text key"],
    ["4200", "a short item"],
    ["0102", "trailing bytes"],
  ]) {
    assert.throws(() => cborToRaw(hex(cbor)), undefined, why);
  }
});
