export interface Template {
  id: string;
  title: string;
  blurb: string;
  memory: number; // MB
  disk: number; // MB
  cpu: number; // 100 = one core
  properties: Record<string, string>;
}

const base = { memory: 3072, disk: 10240, cpu: 200 };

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

/** server.properties is Latin-1 with escapes; plain ASCII is safe everywhere. */
export const escapeProperty = (text: string) =>
  text
    .replace(/\\/g, "\\\\")
    .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
