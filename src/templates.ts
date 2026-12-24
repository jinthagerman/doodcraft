import { COBBLEMON, type Modpack } from "./modpacks.ts";

export interface Template {
  id: string;
  title: string;
  blurb: string;
  disk: number; // MB
  cpu: number; // 100 = one core
  properties: Record<string, string>;
  /** Without one it is a plain Paper world. */
  pack?: Modpack;
}

/** MB for a plain world, and for one with mods or plugins. Decided each time it starts. */
export const PLAIN_MEMORY = 2048;
export const MODDED_MEMORY = 4096;
/** Any other size was chosen by hand in Pelican, and is kept. 3072 is what older doodcrafts gave every world. */
export const isOurSize = (memory: number) => [PLAIN_MEMORY, 3072, MODDED_MEMORY].includes(memory);

const base = { disk: 10240, cpu: 200 };

/** What kids can pick from. Add an entry here to offer another kind of world. */
export const templates: Template[] = [
  {
    ...base,
    id: "survival",
    title: "Survival",
    blurb: "Gather, build and stay alive. Monsters come out at night.",
    properties: { gamemode: "survival", difficulty: "normal" },
  },
  {
    ...base,
    id: "creative",
    title: "Creative",
    blurb: "Unlimited blocks, and you can fly.",
    properties: { gamemode: "creative", "force-gamemode": "true", difficulty: "peaceful" },
  },
  {
    id: "cobblemon",
    title: "Cobblemon",
    blurb: "Catch, train and battle Pokémon. Everyone who joins needs the Cobblemon pack.",
    // It takes about half a minute to wake with two cores, and Minecraft stops waiting after that.
    disk: 20480,
    cpu: 400,
    // Without allow-flight, players riding something that flies get thrown out.
    properties: { gamemode: "survival", difficulty: "normal", "allow-flight": "true" },
    pack: COBBLEMON,
  },
];

export const findTemplate = (id: string) => templates.find((t) => t.id === id);

/** Apply settings to a server.properties file, keeping every line that is not being changed. */
export function mergeProperties(text: string, values: Record<string, string>): string {
  const left = new Map(Object.entries(values));
  const lines = text.split(/\r?\n/).filter((line, i, all) => line || i < all.length - 1);
  const out = lines.map((line) => {
    const key = /^\s*([^#!=:\s]+)\s*[=:]/.exec(line)?.[1];
    if (key === undefined || !left.has(key)) return line;
    const value = left.get(key)!;
    left.delete(key);
    return `${key}=${value}`;
  });
  for (const [key, value] of left) out.push(`${key}=${value}`);
  return out.join("\n") + "\n";
}

/** Make Paper's config/paper-global.yml accept players from our Velocity proxy, and only from there. */
export function acceptVelocity(text: string, secret: string): string {
  const values = { enabled: "true", "online-mode": "true", secret: JSON.stringify(secret) };
  const lines = Object.entries(values).map(([key, value]) => `    ${key}: ${value}\n`);
  // Paper fills in everything else when it starts.
  if (!text.trim()) return `proxies:\n  velocity:\n${lines.join("")}`;
  const block = /^proxies:[^\S\n]*\n(?:(?:[ #].*)?\n)*?  velocity:[^\S\n]*\n((?:(?:    .*)?\n)*)/m.exec(text.replace(/\r\n/g, "\n") + "\n");
  if (!block) throw new Error("paper-global.yml has no proxies.velocity section");
  const start = block.index + block[0].length - block[1]!.length;
  const rest = block[1]!.replace(/^    (enabled|online-mode|secret):.*\n/gm, "");
  const whole = text.replace(/\r\n/g, "\n");
  return whole.slice(0, start) + lines.join("") + rest + whole.slice(start + block[1]!.length);
}

/** server.properties is Latin-1 with escapes; plain ASCII is safe everywhere. */
export const escapeProperty = (text: string) =>
  text
    .replace(/\\/g, "\\\\")
    .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
