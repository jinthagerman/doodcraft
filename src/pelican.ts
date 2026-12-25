/** The parts of Pelican Panel 1.x's API that doodcraft uses. */
import type { Config } from "./config.ts";

export type Signal = "start" | "stop" | "restart";

export interface Server {
  id: number;
  uuid: string;
  external_id: string | null;
  /** null once installed; otherwise installing, install_failed, suspended, ... */
  status: string | null;
  allocation: number | null;
  limits: { memory: number; swap: number; disk: number; io: number; cpu: number; threads: string | null };
  feature_limits: { databases: number; allocations: number; backups: number };
  relationships?: {
    allocations?: { data: { attributes: { id: number; ip: string; alias: string | null; port: number } }[] };
  };
}

export interface Backup {
  uuid: string;
  name: string;
  is_successful: boolean;
  is_locked: boolean;
  bytes: number;
  created_at: string;
  /** null while it is being made. */
  completed_at: string | null;
}

export class PelicanError extends Error {
  /** 0 when there was no answer at all. */
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** What nas/modpack-egg.yaml installs. */
export interface Install {
  java: number;
  /** A Modrinth pack, or only the index out of one. */
  url: string;
  sha512: string;
  extraMods?: { url: string; sha512: string }[];
  /** A .tar.gz with a world to start from. */
  world?: { url: string; sha512: string };
}

interface Item<T> {
  attributes: T;
}

/** Leaves Java more than the egg's own 95% does. It needs memory beside Minecraft's, and would get killed. */
const JAVA = "java -Xms128M -XX:MaxRAMPercentage=75.0 -Dterminal.jline=false -Dterminal.ansi=true";
const MODPACK_EGG = "Doodcraft Modpack";

export class Pelican {
  private config: Config;
  private eggs = new Map<string, number>();

  constructor(config: Config) {
    this.config = config;
  }

  private async request(method: string, path: string, body?: unknown, text?: string, timeout = 20_000): Promise<Response> {
    const key = path.startsWith("/api/application") ? this.config.appKey : this.config.clientKey;
    let response: Response;
    try {
      response = await fetch(this.config.pelicanUrl + path, {
        method,
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: "application/json",
          "Content-Type": text === undefined ? "application/json" : "text/plain",
        },
        body: text ?? (body === undefined ? undefined : JSON.stringify(body)),
        redirect: "error",
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      throw new PelicanError(0, `${method} ${path}: no answer (${(e as Error).message})`);
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 500);
      throw new PelicanError(response.status, `${method} ${path}: ${response.status} ${detail}`);
    }
    return response;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await (await this.request(method, path, body)).json()) as T;
  }

  private async findEgg(name: string): Promise<number> {
    if (!this.eggs.has(name)) {
      const eggs = await this.json<{ data: Item<{ id: number; name: string }>[] }>("GET", "/api/application/eggs");
      const egg = eggs.data.find((e) => e.attributes.name.toLowerCase() === name.toLowerCase());
      if (!egg) throw new PelicanError(404, `Pelican has no egg named "${name}". Import it first.`);
      this.eggs.set(name, egg.attributes.id);
    }
    return this.eggs.get(name)!;
  }

  async create(world: { externalId: string; name: string; memory: number; disk: number; cpu: number; install?: Install }): Promise<Server> {
    const reply = await this.json<Item<Server>>("POST", "/api/application/servers", {
      external_id: world.externalId,
      name: world.name,
      user: this.config.ownerId,
      ...(world.install ? await this.modded(world.install) : await this.plain()),
      limits: { memory: world.memory, swap: 0, disk: world.disk, io: 500, cpu: world.cpu },
      feature_limits: { databases: 0, allocations: 0, backups: 20 },
      deploy: { tags: [], dedicated_ip: false, port_range: [this.config.portRange] },
      // The settings files have to be written before the first start.
      start_on_completion: false,
    });
    return reply.attributes;
  }

  private async plain() {
    return {
      egg: await this.findEgg(this.config.egg),
      startup: `${JAVA} -jar {{SERVER_JARFILE}}`,
      environment: {
        MINECRAFT_VERSION: this.config.minecraftVersion,
        BUILD_NUMBER: "latest",
        SERVER_JARFILE: "server.jar",
        // Paper's download service refuses requests without one.
        USER_AGENT: "doodcraft/0.1",
      },
    };
  }

  private async modded({ java, url, sha512, extraMods, world }: Install) {
    return {
      egg: await this.findEgg(MODPACK_EGG),
      startup: `${JAVA} @launch_args.txt`,
      docker_image: `ghcr.io/pelican-eggs/yolks:java_${java}`,
      environment: {
        PACK_URL: url,
        PACK_SHA512: sha512,
        ...(extraMods && { EXTRA_MODS: extraMods.map((m) => `${m.url} ${m.sha512}`).join(" ") }),
        ...(world && { WORLD_URL: world.url, WORLD_SHA512: world.sha512 }),
      },
    };
  }

  /** The server made for this external id, or undefined if there is none. */
  async findExternal(externalId: string): Promise<Server | undefined> {
    try {
      const path = `/api/application/servers/external/${encodeURIComponent(externalId)}`;
      return (await this.json<Item<Server>>("GET", path)).attributes;
    } catch (e) {
      if (e instanceof PelicanError && e.status === 404) return undefined;
      throw e;
    }
  }

  async list(): Promise<Server[]> {
    const all: Server[] = [];
    for (let page = 1, pages = 1; page <= pages; page++) {
      const reply = await this.json<{ data: Item<Server>[]; meta: { pagination: { total_pages: number } } }>(
        "GET",
        `/api/application/servers?include=allocations&per_page=100&sort=id&page=${page}`,
      );
      all.push(...reply.data.map((d) => d.attributes));
      pages = reply.meta.pagination.total_pages;
    }
    return all;
  }

  /** offline, starting, running, stopping, ... Pelican caches this for up to 20 seconds. */
  async state(uuid: string): Promise<string> {
    const path = `/api/client/servers/${uuid}/resources`;
    return (await this.json<Item<{ current_state: string }>>("GET", path)).attributes.current_state;
  }

  async power(uuid: string, signal: Signal) {
    await this.request("POST", `/api/client/servers/${uuid}/power`, { signal });
  }

  /** Type a command into a running server's console. */
  async command(uuid: string, command: string) {
    await this.request("POST", `/api/client/servers/${uuid}/command`, { command });
  }

  async names(uuid: string, directory: string): Promise<string[]> {
    const path = `/api/client/servers/${uuid}/files/list?directory=${encodeURIComponent(directory)}`;
    return (await this.json<{ data: Item<{ name: string }>[] }>("GET", path)).data.map((f) => f.attributes.name);
  }

  async hasMod(uuid: string, file: string): Promise<boolean> {
    return (await this.names(uuid, "/mods/")).includes(file);
  }

  /** Whether anything else than these is installed in its mods or plugins folder. */
  async hasMods(uuid: string, except: string[] = []): Promise<boolean> {
    const folders = (await this.names(uuid, "/")).filter((name) => name === "mods" || name === "plugins");
    const inside = await Promise.all(folders.map((folder) => this.names(uuid, `/${folder}/`)));
    return inside.flat().some((name) => /\.jar$/i.test(name) && !except.includes(name));
  }

  /** A file's text, or "" if it does not exist. */
  async readFile(uuid: string, file: string): Promise<string> {
    // Asking for a missing file gives an unclear error, so look for each part of its path first.
    let directory = "/";
    for (const part of file.split("/")) {
      if (!(await this.names(uuid, directory)).includes(part)) return "";
      directory += `${part}/`;
    }
    return await (await this.request("GET", `/api/client/servers/${uuid}/files/contents?file=${encodeURIComponent(file)}`)).text();
  }

  async writeFile(uuid: string, file: string, text: string) {
    const path = `/api/client/servers/${uuid}/files/write?file=${encodeURIComponent(file)}`;
    await this.request("POST", path, undefined, text);
  }

  /** Pack folders into one .tar.gz beside them. Answers when it is done. */
  async compress(uuid: string, files: string[], name: string): Promise<string> {
    const path = `/api/client/servers/${uuid}/files/compress`;
    const reply = await this.request("POST", path, { root: "/", files, name, extension: "tar.gz" }, undefined, 15 * 60_000);
    return ((await reply.json()) as Item<{ name: string }>).attributes.name;
  }

  async deleteFiles(uuid: string, files: string[]) {
    await this.request("POST", `/api/client/servers/${uuid}/files/delete`, { root: "/", files });
  }

  /** A file of any size, straight from the game host. */
  async download(uuid: string, file: string): Promise<ReadableStream<Uint8Array>> {
    const path = `/api/client/servers/${uuid}/files/download?file=${encodeURIComponent(file)}`;
    let { url } = (await this.json<Item<{ url: string }>>("GET", path)).attributes;
    if (this.config.wingsUrl) url = this.config.wingsUrl + url.replace(/^https?:\/\/[^/]+/, "");
    const response = await fetch(url, { redirect: "error" }).catch((e) => {
      throw new PelicanError(0, `download: no answer (${(e as Error).message})`);
    });
    if (!response.ok || !response.body) throw new PelicanError(response.status, `download: ${response.status}`);
    return response.body;
  }

  /** Worlds made in an older doodcraft, or by hand, may keep fewer. */
  async allowBackups(id: number, count: number) {
    const { attributes } = await this.json<Item<Server>>("GET", `/api/application/servers/${id}`);
    if (attributes.feature_limits.backups >= count) return;
    await this.request("PATCH", `/api/application/servers/${id}/build`, {
      allocation: attributes.allocation,
      feature_limits: { ...attributes.feature_limits, backups: count },
    });
  }

  /** Takes effect the next time it starts. */
  async setMemory(id: number, memory: number) {
    const { attributes } = await this.json<Item<Server>>("GET", `/api/application/servers/${id}`);
    await this.request("PATCH", `/api/application/servers/${id}/build`, {
      allocation: attributes.allocation,
      feature_limits: attributes.feature_limits,
      limits: { ...attributes.limits, memory },
    });
  }

  async backups(uuid: string): Promise<Backup[]> {
    const reply = await this.json<{ data: Item<Backup>[] }>("GET", `/api/client/servers/${uuid}/backups?per_page=50`);
    return reply.data.map((d) => d.attributes);
  }

  async backup(uuid: string, backup: string): Promise<Backup> {
    return (await this.json<Item<Backup>>("GET", `/api/client/servers/${uuid}/backups/${backup}`)).attributes;
  }

  async startBackup(uuid: string, name: string, ignored: string): Promise<Backup> {
    return (await this.json<Item<Backup>>("POST", `/api/client/servers/${uuid}/backups`, { name, ignored })).attributes;
  }

  async deleteBackup(uuid: string, backup: string) {
    await this.request("DELETE", `/api/client/servers/${uuid}/backups/${backup}`);
  }

  /** Replace everything in the server's folder. Pelican first checks that the whole backup can be read. */
  async restore(uuid: string, backup: string) {
    await this.request("POST", `/api/client/servers/${uuid}/backups/${backup}/restore`, { truncate: true });
  }

  /** How the last finished restore went. */
  async lastRestore(uuid: string): Promise<{ id: string; worked: boolean } | undefined> {
    const path = `/api/client/servers/${uuid}/activity?sort=-timestamp&filter[event]=server:backup.restore-`;
    const { data } = await this.json<{ data: Item<{ id: string; event: string }>[] }>("GET", path);
    const last = data.map((d) => d.attributes).find((a) => /restore-(complete|failed)$/.test(a.event));
    return last && { id: last.id, worked: last.event.endsWith("complete") };
  }
}
