// Node で動かすとき：音声ファイルをフォルダに置く。
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { contentTypeOf, type ByteRange, type FileStore, type StoredFile } from "./files.ts";

export class FsFileStore implements FileStore {
  private root: string;
  constructor(root: string) {
    this.root = root;
  }
  private path(key: string) {
    return join(this.root, ...key.split("/"));
  }
  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, _size: number, _type: string) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    const tmp = p + ".part";
    if (body instanceof Uint8Array) await writeFile(tmp, body);
    else await pipeline(Readable.fromWeb(body as any), createWriteStream(tmp));
    await rename(tmp, p);
  }
  async get(key: string, range?: ByteRange): Promise<StoredFile | null> {
    const p = this.path(key);
    try {
      const s = await stat(p);
      const opts = range ? { start: range.offset, end: range.offset + range.length - 1 } : undefined;
      return { body: Readable.toWeb(createReadStream(p, opts)) as unknown as ReadableStream<Uint8Array>, size: range ? range.length : s.size, contentType: contentTypeOf(key) };
    } catch {
      return null;
    }
  }
  async head(key: string) {
    try {
      return (await stat(this.path(key))).size;
    } catch {
      return null;
    }
  }
  async deletePrefix(prefix: string) {
    const dir = this.path(prefix.replace(/\/$/, ""));
    try {
      await stat(dir);
    } catch {
      return 0;
    }
    await rm(dir, { recursive: true, force: true });
    return 1;
  }
}

