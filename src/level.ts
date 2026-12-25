/** Reads and changes a world's level.dat, which is gzipped NBT. */
import { gunzipSync, gzipSync } from "node:zlib";

export interface Level {
  gamemode: string;
  difficulty: string;
  hardcore: boolean;
  /** level.dat as a server should have it. */
  data: Buffer;
  /** The single player host's own data, if this version of Minecraft keeps it in level.dat. */
  host?: { uuid: string; data: Buffer };
}

const GAMEMODES = ["survival", "creative", "adventure", "spectator"];
const DIFFICULTIES = ["peaceful", "easy", "normal", "hard"];
const COMPOUND = 10;

interface Tag {
  type: number;
  /** Where the whole tag starts, name included, and where its value does. */
  from: number;
  value: number;
  end: number;
}

/** Where the value of this type that starts at `at` ends. */
function skip(data: Buffer, type: number, at: number, depth = 0): number {
  if (depth > 512) throw new Error("nested too deeply");
  const fixed = [0, 1, 2, 4, 8, 4, 8][type];
  if (fixed) return at + fixed;
  if (type === 7) return at + 4 + data.readInt32BE(at);
  if (type === 8) return at + 2 + data.readUInt16BE(at);
  if (type === 11) return at + 4 + 4 * data.readInt32BE(at);
  if (type === 12) return at + 4 + 8 * data.readInt32BE(at);
  if (type === 9) {
    const inner = data.readUInt8(at);
    const count = data.readInt32BE(at + 1);
    at += 5;
    for (let i = 0; i < count; i++) at = skip(data, inner, at, depth + 1);
    return at;
  }
  if (type === COMPOUND) return [...tags(data, at, depth)].at(-1)![1].end;
  throw new Error(`unknown tag type ${type}`);
}

/** Everything in the compound that starts at `at`. The last one, with type 0, is its end. */
function* tags(data: Buffer, at: number, depth = 0): Generator<[name: string, tag: Tag]> {
  for (;;) {
    const type = data.readUInt8(at);
    if (type === 0) return yield ["", { type, from: at, value: at, end: at + 1 }];
    const value = at + 3 + data.readUInt16BE(at + 1);
    const end = skip(data, type, value, depth + 1);
    if (end <= at || end > data.length) throw new Error("cut off");
    yield [data.toString("utf8", at + 3, value), { type, from: at, value, end }];
    at = end;
  }
}

/** Throws if it isn't a level.dat. */
export function readLevel(file: Buffer): Level {
  const data = gunzipSync(file, { maxOutputLength: 64 << 20 });
  if (data.readUInt8(0) !== COMPOUND) throw new Error("not NBT");
  const inside = (tag?: Tag) => new Map(tag?.type === COMPOUND ? tags(data, tag.value) : []);
  const root = new Map(tags(data, 3 + data.readUInt16BE(1)));
  const top = root.get("Data");
  if (top?.type !== COMPOUND) throw new Error("no Data in it");
  const level = inside(top);
  const byte = (tag?: Tag) => (tag?.type === 1 ? data.readInt8(tag.value) : undefined);

  // Minecraft 26 keeps these three together, older ones next to everything else.
  const settings = inside(level.get("difficulty_settings"));
  const named = settings.get("difficulty");
  const difficulty = named?.type === 8 ? data.toString("utf8", named.value + 2, named.end) : DIFFICULTIES[byte(level.get("Difficulty")) ?? 2];
  const type = level.get("GameType");
  const found: Level = {
    gamemode: (type?.type === 3 && GAMEMODES[data.readInt32BE(type.value)]) || "survival",
    difficulty: difficulty && DIFFICULTIES.includes(difficulty) ? difficulty : "normal",
    hardcore: byte(settings.get("hardcore") ?? level.get("hardcore")) === 1,
    data: file,
  };

  const player = level.get("Player");
  if (player?.type === COMPOUND) {
    // Servers never update this copy. If it stayed, single player would go back to it once the world returns.
    found.data = gzipSync(Buffer.concat([data.subarray(0, player.from), data.subarray(player.end)]));
    const id = inside(player).get("UUID");
    if (id?.type === 11 && data.readInt32BE(id.value) === 4) {
      const uuid = data.toString("hex", id.value + 4, id.end).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
      const head = Buffer.from([COMPOUND, 0, 0]);
      found.host = { uuid, data: gzipSync(Buffer.concat([head, data.subarray(player.value, player.end)])) };
    }
  }
  return found;
}
