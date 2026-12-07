import { test } from "node:test";
import assert from "node:assert/strict";
import { docMeta } from "../src/sync.ts";

test("docMeta defaults missing documents and fields", () => {
  for (const doc of [null, {}]) {
    const { find, ...meta } = docMeta(doc);
    assert.deepEqual(meta, {
      title: "", startedAt: "", endedAt: null, people: [], utterances: 0,
      hasNotes: false, hasSummary: false,
    });
    assert.equal(find.trim(), "");
  }
});

test("docMeta combines names and builds the lowercase search text", () => {
  const meta = docMeta({
    meeting: { title: "DESIGN REVIEW", startedAt: "2026-01-02T10:00:00Z", endedAt: "2026-01-02T10:30:00Z" },
    organizer: { name: "FACILITATOR" },
    participants: [null, { name: 42 }, {}, { name: "" }, { name: "PRESENTER" }],
    notes: "ACTION ITEMS",
    summary: "DECISIONS",
  });
  assert.equal(meta.title, "DESIGN REVIEW");
  assert.equal(meta.startedAt, "2026-01-02T10:00:00Z");
  assert.equal(meta.endedAt, "2026-01-02T10:30:00Z");
  assert.deepEqual(meta.people, ["FACILITATOR", "PRESENTER"]);
  assert.equal(meta.find, "design review\naction items\ndecisions\nfacilitator\npresenter");
  assert.equal(meta.hasNotes, true);
  assert.equal(meta.hasSummary, true);
});

test("docMeta counts only visible utterances with nonblank text", () => {
  const meta = docMeta({
    utterances: [
      { text: "First line" }, { text: "Second line", hiddenReason: null },
      { text: "Hidden line", hiddenReason: "discarded" }, { text: " \t\n" },
      { text: 7 }, null,
    ],
  });
  assert.equal(meta.utterances, 2);
});

test("docMeta treats only nonblank strings as notes or summaries", () => {
  for (const value of ["", " \t\n", { text: "not a string" }]) {
    const meta = docMeta({ notes: value, summary: value });
    assert.equal(meta.hasNotes, false);
    assert.equal(meta.hasSummary, false);
  }
});
