/** Checks and changes worlds on their way in and out, as unpacked .tar files. */
import { UserError } from "./errors.ts";
import { type Level, readLevel } from "./level.ts";

const BLOCK = 512;
const SMALL = 64 << 20;
const NOT_A_WORLD = "That isn't a Minecraft world, or it got damaged on the way.";

class Source {
  private from: AsyncIterator<Buffer>;
  private rest: Buffer = Buffer.alloc(0);
  constructor(from: AsyncIterable<Buffer>) {
    this.from = from[Symbol.asyncIterator]();
  }

  /** Exactly this many bytes, in pieces. */
  async *pieces(size: number): AsyncGenerator<Buffer> {
    while (size > 0) {
      if (!this.rest.length) {
        const { value, done } = await this.from.next();
        if (done) throw new UserError(NOT_A_WORLD);
        this.rest = value;
      }
      const piece = this.rest.subarray(0, size);
      this.rest = this.rest.subarray(piece.length);
      size -= piece.length;
      yield piece;
    }
  }

  async take(size: number): Promise<Buffer> {
    if (size > SMALL) throw new UserError(NOT_A_WORLD);
    const all: Buffer[] = [];
    for await (const piece of this.pieces(size)) all.push(piece);
    return Buffer.concat(all);
  }

  /** Read to the end, so that anything wrong with the compression shows up. */
  async finish() {
    while (!(await this.from.next()).done);
  }
}

const padding = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK;

function number(field: Buffer): number {
  // GNU tar writes numbers that don't fit in binary.
  if (field[0]! & 0x80) return Number(BigInt(`0x${field.toString("hex")}`) & ((1n << 62n) - 1n));
  const text = field.toString("latin1").replace(/\0.*$/s, "").trim();
  if (!/^[0-7]*$/.test(text)) throw new UserError(NOT_A_WORLD);
  return parseInt(text || "0", 8);
}

const text = (field: Buffer) => field.toString("utf8").replace(/\0.*$/s, "");

function header(path: string, size: number, folder = false): Buffer[] {
  const name = Buffer.from(folder ? `${path}/` : path);
  const make = (short: Buffer, type: string, bytes: number) => {
    const block = Buffer.alloc(BLOCK);
    short.copy(block, 0, 0, 100);
    block.write(folder ? "0000755\0" : "0000644\0", 100);
    block.write("0000000\0", 108);
    block.write("0000000\0", 116);
    block.write(`${bytes.toString(8).padStart(11, "0")}\0`, 124);
    block.write("00000000000\0", 136);
    block.write("        ", 148);
    block.write(type, 156);
    block.write("ustar\x0000", 257);
    const sum = block.reduce((a, b) => a + b, 0);
    block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return block;
  };
  const main = make(name, folder ? "5" : "0", size);
  if (name.length <= 100) return [main];
  // " path=<name>\n" with its own length, counted with itself, in front.
  const record = Buffer.concat([Buffer.from(" path="), name, Buffer.from("\n")]);
  let length = record.length;
  while (length !== record.length + String(length).length) length = record.length + String(length).length;
  const body = Buffer.concat([Buffer.from(String(length)), record]);
  return [make(Buffer.from("long-name"), "x", body.length), body, Buffer.alloc(padding(body.length)), main];
}

/** The path in a cleaned form, or undefined for the archive's own root. */
function clean(path: string): string | undefined {
  path = path.replace(/^(\.\/+)+/, "").replace(/\/+$/, "");
  if (!path || path === ".") return undefined;
  const parts = path.split("/");
  if (/[\\\p{Cc}\ufffd]/u.test(path) || parts.some((p) => !p || p === "." || p === "..") || path.length > 1000) {
    throw new UserError("The world has a file with an odd name.");
  }
  if (!["world", "config"].includes(parts[0]!)) throw new UserError("Only the world and its config folder can be sent.");
  return path;
}

interface Entry {
  path: string;
  folder: boolean;
  size: number;
  /** Everything in it, for small files. This or pieces() has to be used before going on. */
  all(): Promise<Buffer>;
  pieces(): AsyncIterable<Buffer>;
}

async function* entries(source: Source, maxBytes: number): AsyncGenerator<Entry> {
  let longPath: string | undefined;
  let longSize: number | undefined;
  let total = 0;
  for (;;) {
    const block = await source.take(BLOCK);
    if (block.every((b) => b === 0)) return source.finish();
    const sum = block.reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0);
    if (sum !== number(block.subarray(148, 156))) throw new UserError(NOT_A_WORLD);
    const type = String.fromCharCode(block[156]!);
    const size = (/[05\0]/.test(type) ? longSize : undefined) ?? number(block.subarray(124, 136));
    total += size + BLOCK;
    if (total > maxBytes) throw new UserError("That world is too big to move.", 413);

    if ("xgLK".includes(type)) {
      const body = await source.take(size);
      await source.take(padding(size));
      if (type === "L") longPath = text(body);
      if (type !== "x") continue;
      for (let at = 0; at < body.length; ) {
        const space = body.indexOf(32, at);
        const length = Number(body.toString("latin1", at, space));
        if (space < 0 || !(length > 0) || at + length > body.length) throw new UserError(NOT_A_WORLD);
        const record = body.toString("utf8", space + 1, at + length - 1);
        if (record.startsWith("path=")) longPath = record.slice(5);
        if (record.startsWith("size=")) longSize = Number(record.slice(5));
        at += length;
      }
      if (longSize !== undefined && !(Number.isSafeInteger(longSize) && longSize >= 0)) throw new UserError(NOT_A_WORLD);
      continue;
    }
    const prefix = block.toString("latin1", 257, 263) === "ustar\0" ? text(block.subarray(345, 500)) : "";
    const path = clean(longPath ?? (prefix ? `${prefix}/` : "") + text(block.subarray(0, 100)));
    longPath = longSize = undefined;
    const folder = type === "5";
    if (!folder && type !== "0" && type !== "\0") throw new UserError("Only files and folders can be sent, no links.");
    if (!folder && !path?.includes("/")) throw new UserError(NOT_A_WORLD);
    if (path) yield { path, folder, size, all: () => source.take(size), pieces: () => source.pieces(size) };
    if (!folder) await source.take(padding(size));
  }
}

function* whole(path: string, data: Buffer) {
  yield* header(path, data.length);
  yield data;
  yield Buffer.alloc(padding(data.length));
}

async function* same({ path, folder, size, pieces }: Entry) {
  yield* header(path, folder ? 0 : size, folder);
  if (folder) return;
  yield* pieces();
  yield Buffer.alloc(padding(size));
}

async function drop({ folder, pieces }: Entry) {
  if (!folder) for await (const _ of pieces());
}

const hostFile = (level?: Level) => level?.host && `world/playerdata/${level.host.uuid}.dat`;

export async function* cleanArchive(from: AsyncIterable<Buffer>, maxBytes: number, found: (level: Level) => void): AsyncGenerator<Buffer> {
  const seen = new Set<string>();
  let level: Level | undefined;
  for await (const entry of entries(new Source(from), maxBytes)) {
    const { path, folder } = entry;
    if (!folder && seen.has(path)) throw new UserError("The same file was sent twice.");
    if (!folder) seen.add(path);
    if (path === "world/level.dat" && !folder) {
      const data = await entry.all();
      try {
        level = readLevel(data);
      } catch {
        throw new UserError("Its level.dat can't be read. Open the world once in Minecraft, close it and try again.");
      }
      yield* whole(path, level.data);
    } else if (path === "world/session.lock" || path === hostFile(level)) await drop(entry);
    else yield* same(entry);
  }
  if (!level) throw new UserError("There is no world in there.");
  // Single player goes by level.dat, not by this file. If it was already passed on, unpacking keeps this later one.
  if (level.host) yield* whole(hostFile(level)!, level.host.data);
  found(level);
  yield Buffer.alloc(2 * BLOCK);
}

const ROOT_DATA = "world/data/minecraft/";
const DIMENSION_DATA = /^world\/dimensions\/minecraft\/(\w+)\/data\/minecraft\/(game_rules|scheduled_events|wandering_trader|weather|world_clocks|world_gen_settings)\.dat$/;

/**
 * Turns a world as Paper keeps it into one single player can open. From Minecraft 26 on, Paper gives each dimension its own
 * seed, rules and weather. Everyone else has them once, and can't open the world without. The overworld's are used.
 */
export async function* fromPaper(from: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const shared = new Map<string, Buffer>();
  for await (const entry of entries(new Source(from), Infinity)) {
    const { path, folder, size } = entry;
    const [, dimension, name] = DIMENSION_DATA.exec(path) ?? [];
    if (dimension === "overworld") shared.set(`${ROOT_DATA}${name}.dat`, await entry.all());
    else if (dimension || /^world\/dimensions\/.*\/(data\/paper(\/.*)?|paper-world\.yml)$/.test(path) || path === "world/session.lock") await drop(entry);
    // Kept back, in case the overworld has a newer one.
    else if (!folder && path.startsWith(ROOT_DATA) && size < 1 << 20) shared.has(path) ? await drop(entry) : shared.set(path, await entry.all());
    else yield* same(entry);
  }
  for (const [path, data] of shared) yield* whole(path, data);
  yield Buffer.alloc(2 * BLOCK);
}
