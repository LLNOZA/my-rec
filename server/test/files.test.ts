import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contentTypeOf, meetingPrefix, parseRange, validFileKey } from "../src/files.ts";

describe("parseRange", () => {
  it("returns null when header is null, empty, unsupported, or multi-range", () => {
    assert.equal(parseRange(null, 1000), null);
    assert.equal(parseRange("", 1000), null);
    assert.equal(parseRange("bytes=", 1000), null);
    assert.equal(parseRange("bytes=-", 1000), null);
    assert.equal(parseRange("items=0-10", 1000), null);
    assert.equal(parseRange("bytes=0-99,200-299", 1000), null);
  });

  it("parses explicit start and end ranges", () => {
    assert.deepEqual(parseRange("bytes=0-99", 1000), { offset: 0, length: 100 });
    assert.deepEqual(parseRange("  bytes=10-19  ", 1000), { offset: 10, length: 10 });
  });

  it("parses open-ended ranges", () => {
    assert.deepEqual(parseRange("bytes=100-", 1000), { offset: 100, length: 900 });
  });

  it("clamps end to size - 1", () => {
    assert.deepEqual(parseRange("bytes=900-5000", 1000), { offset: 900, length: 100 });
  });

  it("parses suffix ranges and clamps when suffix exceeds size", () => {
    assert.deepEqual(parseRange("bytes=-500", 1000), { offset: 500, length: 500 });
    assert.deepEqual(parseRange("bytes=-500", 200), { offset: 0, length: 200 });
  });

  it('returns "invalid" for bytes=-0, start >= size, end < start, or size 0', () => {
    assert.equal(parseRange("bytes=-0", 1000), "invalid");
    assert.equal(parseRange("bytes=1000-1050", 1000), "invalid");
    assert.equal(parseRange("bytes=1000-", 1000), "invalid");
    assert.equal(parseRange("bytes=200-100", 1000), "invalid");
    assert.equal(parseRange("bytes=0-0", 0), "invalid");
    assert.equal(parseRange("bytes=0-", 0), "invalid");
    assert.equal(parseRange("bytes=-1", 0), "invalid");
  });
});

describe("validFileKey", () => {
  it("accepts valid meetings/ and preps/ keys", () => {
    assert.equal(validFileKey("meetings/m-123/audio_1.m4a"), true);
    assert.equal(validFileKey("preps/user_1/doc-2.png"), true);
  });

  it("rejects unsupported prefixes and wrong segment counts", () => {
    assert.equal(validFileKey("other/m-123/audio.m4a"), false);
    assert.equal(validFileKey("meetings/m-123"), false);
    assert.equal(validFileKey("meetings/m-123/sub/audio.m4a"), false);
    assert.equal(validFileKey("meetings//audio.m4a"), false);
    assert.equal(validFileKey("meetings/m-123/"), false);
  });

  it("rejects path traversal and ..", () => {
    assert.equal(validFileKey("meetings/../audio.m4a"), false);
    assert.equal(validFileKey("meetings/m-123/.."), false);
    assert.equal(validFileKey("meetings/m-123/a..b.m4a"), false);
    assert.equal(validFileKey("preps/u1/file..png"), false);
  });

  it("rejects leading dot in filename", () => {
    assert.equal(validFileKey("meetings/m-123/.hidden"), false);
    assert.equal(validFileKey("preps/u1/.env"), false);
  });

  it("enforces segment length limits", () => {
    assert.equal(validFileKey(`meetings/${"a".repeat(64)}/file.m4a`), true);
    assert.equal(validFileKey(`meetings/${"a".repeat(65)}/file.m4a`), false);
    assert.equal(validFileKey(`meetings/m1/${"f".repeat(128)}`), true);
    assert.equal(validFileKey(`meetings/m1/${"f".repeat(129)}`), false);
  });
});

describe("meetingPrefix", () => {
  it("returns the meetings/<id>/ prefix", () => {
    assert.equal(meetingPrefix("m-123"), "meetings/m-123/");
  });
});

describe("contentTypeOf", () => {
  it("maps known extensions and falls back to application/octet-stream", () => {
    assert.equal(contentTypeOf("meetings/m1/a.m4a"), "audio/mp4");
    assert.equal(contentTypeOf("meetings/m1/a.wav"), "audio/wav");
    assert.equal(contentTypeOf("meetings/m1/a.mp3"), "audio/mpeg");
    assert.equal(contentTypeOf("meetings/m1/a.webm"), "audio/webm");
    assert.equal(contentTypeOf("meetings/m1/a.mp4"), "video/mp4");
    assert.equal(contentTypeOf("preps/u1/a.jpg"), "image/jpeg");
    assert.equal(contentTypeOf("preps/u1/a.jpeg"), "image/jpeg");
    assert.equal(contentTypeOf("preps/u1/a.png"), "image/png");
    assert.equal(contentTypeOf("preps/u1/a.txt"), "application/octet-stream");
    assert.equal(contentTypeOf("preps/u1/noext"), "application/octet-stream");
  });
});
