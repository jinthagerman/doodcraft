import { connect } from "node:net";

function varint(n: number): Buffer {
  const bytes: number[] = [];
  do {
    const low = n & 127;
    n >>>= 7;
    bytes.push(n ? low | 128 : low);
  } while (n);
  return Buffer.from(bytes);
}

/** The number at `at` and where it ends, or undefined if it has not all arrived. */
function readVarint(data: Buffer, at: number): [value: number, end: number] | undefined {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    const byte = data[at + i];
    if (byte === undefined) return undefined;
    value |= (byte & 127) << (7 * i);
    if (byte < 128) return [value, at + i + 1];
  }
  throw new Error("not a Minecraft server");
}

const packet = (...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([varint(body.length), body]);
};

/** How many people are playing, asked the way Minecraft's server list does. Rejects if there is no clear answer. */
export function countPlayers(host: string, port: number, timeout = 3_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, host);
    const finish = (error?: Error, count?: number) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(count!);
    };
    const timer = setTimeout(() => finish(new Error("no answer")), timeout);
    socket.on("error", finish);
    socket.on("close", () => finish(new Error("closed without an answer")));
    socket.on("connect", () => {
      const name = Buffer.from(host);
      const portBytes = Buffer.from([port >> 8, port & 255]);
      // A handshake that asks for the status (1), then the request itself.
      socket.write(Buffer.concat([packet(varint(0), varint(0), varint(name.length), name, portBytes, varint(1)), packet(varint(0))]));
    });
    let data = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      data = Buffer.concat([data, chunk]);
      try {
        if (data.length > 1_000_000) throw new Error("answer too long");
        const length = readVarint(data, 0);
        if (!length || data.length < length[1] + length[0]) return;
        const id = readVarint(data, length[1])!;
        const text = readVarint(data, id[1])!;
        const online = JSON.parse(data.toString("utf8", text[1], text[1] + text[0])).players?.online;
        if (id[0] !== 0 || !Number.isInteger(online)) throw new Error("no player count in the answer");
        finish(undefined, online);
      } catch (e) {
        finish(e as Error);
      }
    });
  });
}
