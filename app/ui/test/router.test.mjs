import assert from "node:assert/strict";
import { test } from "node:test";
import { href, parseHash } from "../src/router.ts";

test("a meeting link with malformed percent encoding opens home", () => {
  for (const hash of ["#/meeting/%E0", "#/meeting/%ZZ", "#/meeting/%"]) {
    assert.deepEqual(parseHash(hash), { name: "home" }, hash);
  }
});

test("a valid encoded meeting ID round-trips through the router", () => {
  const meeting = { name: "meeting", id: "Team/A #1" };
  assert.deepEqual(parseHash(href(meeting)), meeting);
});
