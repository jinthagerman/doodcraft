import { UserError } from "./errors.ts";

export interface Player {
  uuid: string;
  name: string;
}

const KEEP_MS = 10 * 60_000;
const KEEP_MANY = 300;

const dashed = (id: string) => id.toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
export const isUuid = (text: string) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(text);

/** Looks up Minecraft names and skins at Mojang. */
export class Players {
  private fetch: typeof fetch;
  private now: () => number;
  private kept = new Map<string, { at: number; value: Promise<unknown> }>();

  constructor(fetcher: typeof fetch = fetch, now = Date.now) {
    this.fetch = fetcher;
    this.now = now;
  }

  private keep<T>(key: string, load: () => Promise<T>): Promise<T> {
    const known = this.kept.get(key);
    if (known && this.now() - known.at < KEEP_MS) return known.value as Promise<T>;
    const value = load();
    this.kept.delete(key);
    this.kept.set(key, { at: this.now(), value });
    value.catch(() => this.kept.delete(key));
    if (this.kept.size > KEEP_MANY) this.kept.delete(this.kept.keys().next().value!);
    return value;
  }

  private get(url: string) {
    return this.fetch(url, { redirect: "error", signal: AbortSignal.timeout(8_000) });
  }

  find(name: string): Promise<Player> {
    name = name.trim();
    if (!/^\w{1,16}$/.test(name)) throw new UserError("Minecraft names only have letters, numbers and _, up to 16 of them.");
    return this.keep(`name ${name.toLowerCase()}`, async () => {
      let response: Response;
      try {
        response = await this.get(`https://api.minecraftservices.com/minecraft/profile/lookup/name/${name}`);
        if (response.status === 404) throw new UserError(`There's no Minecraft player called ${name}. Check the spelling.`, 404);
        if (!response.ok) throw new Error(`answered ${response.status}`);
        const found = (await response.json()) as { id: string; name: string };
        const uuid = dashed(found.id);
        if (!isUuid(uuid) || !/^\w{1,16}$/.test(found.name)) throw new Error("unexpected answer");
        return { uuid, name: found.name };
      } catch (e) {
        if (e instanceof UserError) throw e;
        console.error("Mojang name lookup:", (e as Error).message);
        throw new UserError("Can't look up Minecraft names right now. Try again in a minute.", 502);
      }
    });
  }

  /** The player's skin as a PNG, or null if it cannot be had. */
  skin(uuid: string): Promise<Buffer | null> {
    return this.keep(`skin ${uuid}`, async () => {
      const id = uuid.replaceAll("-", "");
      const response = await this.get(`https://sessionserver.mojang.com/session/minecraft/profile/${id}`);
      if (response.status !== 200) return null;
      const profile = (await response.json()) as { properties?: { name: string; value: string }[] };
      const textures = profile.properties?.find((p) => p.name === "textures")?.value ?? "";
      const url: unknown = JSON.parse(Buffer.from(textures, "base64").toString() || "{}").textures?.SKIN?.url;
      const hash = /^https?:\/\/textures\.minecraft\.net\/texture\/([0-9a-f]+)$/.exec(String(url))?.[1];
      if (!hash) return null;
      const image = await this.get(`https://textures.minecraft.net/texture/${hash}`);
      const png = Buffer.from(await image.arrayBuffer());
      return image.ok && png.length < 100_000 && png.subarray(0, 4).toString("latin1") === "\x89PNG" ? png : null;
    }).catch(() => null);
  }
}
