/** Finds out what a Prism instance needs on a server. Asks Modrinth, Mojang, Fabric and NeoForge. */
import { UserError } from "./errors.ts";
import { type Loader, LOADERS, type ModFile } from "./modpacks.ts";

const MODRINTH = "https://api.modrinth.com/v2";
/** What Pelican's Java images come in. */
const JAVAS = [17, 21, 25];
/** These need no extra memory: Fabric API, Lithium and FerriteCore. */
const LIGHT = ["P7dR8mSH", "gvQqBUqZ", "uXXizFIs"];
/** Controlify. Modrinth says it can be on a server, but it does nothing there. */
const PLAYERS_ONLY = ["DOUdJVEm"];

interface Version {
  id: string;
  project_id: string;
  version_type: string;
  date_published: string;
  loaders: string[];
  files: { url: string; filename: string; primary: boolean; hashes: { sha1: string; sha512: string } }[];
  dependencies: { project_id: string | null; dependency_type: string }[];
}

export interface SentMod {
  file: string;
  hash: string;
}

export interface ServerMods {
  minecraft: string;
  loader: Loader;
  loaderVersion: string;
  java: number;
  /** Everything to install, the one for the proxy included. */
  files: ModFile[];
  proxyFile?: string;
  light: string[];
  /** For the person who is moving the world. */
  server: string[];
  playersOnly: string[];
  leftOut: { file: string; why: string }[];
}

export class Mods {
  private fetch: typeof fetch;
  constructor(fetcher: typeof fetch = fetch) {
    this.fetch = fetcher;
  }

  /** The answer, or undefined if there is no such thing. */
  private async ask<T>(url: string, body?: unknown): Promise<T | undefined> {
    try {
      const response = await this.fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers: { "User-Agent": "minecraft-server-setup/1.0", ...(body !== undefined && { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status === 404 || response.status === 400) return undefined;
      if (!response.ok) throw new Error(`answered ${response.status}`);
      return (url.endsWith(".sha512") ? await response.text() : await response.json()) as T;
    } catch (e) {
      console.error(`${new URL(url).hostname}:`, (e as Error).message);
      throw new UserError("Can't look up the mods right now. Try again in a minute.", 502);
    }
  }

  private async java(minecraft: string): Promise<number> {
    const list = await this.ask<{ versions: { id: string; type: string; url: string }[] }>("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json");
    const version = list?.versions.find((v) => v.id === minecraft && v.type === "release");
    if (!version) throw new UserError(`Minecraft ${minecraft} isn't a finished version, so there is no server for it.`);
    const needs = (await this.ask<{ javaVersion?: { majorVersion: number } }>(version.url))?.javaVersion?.majorVersion ?? 8;
    const java = JAVAS.find((j) => j >= needs);
    if (!java) throw new UserError(`Minecraft ${minecraft} needs Java ${needs}, which the server computer doesn't have yet.`);
    return java;
  }

  private async loaderVersion(minecraft: string, loader: Loader, version: string | undefined): Promise<string> {
    if (loader === "fabric") {
      const url = `https://meta.fabricmc.net/v2/versions/loader/${minecraft}`;
      if (!version) {
        const [newest] = (await this.ask<{ loader: { version: string } }[]>(url)) ?? [];
        if (newest) return newest.loader.version;
      } else if (await this.ask(`${url}/${version}`)) return version;
    } else if (version && (await this.ask(`https://maven.neoforged.net/releases/net/neoforged/neoforge/${version}/neoforge-${version}-installer.jar.sha512`))) return version;
    throw new UserError(`There is no ${LOADERS[loader].title} ${version ?? ""} for Minecraft ${minecraft}.`.replace("  ", " "));
  }

  private async newest(project: string, minecraft: string, loader: Loader): Promise<Version | undefined> {
    const query = new URLSearchParams({ loaders: JSON.stringify([loader]), game_versions: JSON.stringify([minecraft]) });
    const all = ((await this.ask<Version[]>(`${MODRINTH}/project/${project}/version?${query}`)) ?? [])
      .sort((a, b) => Date.parse(b.date_published) - Date.parse(a.date_published));
    return all.find((v) => v.version_type === "release") ?? all[0];
  }

  async plan(minecraft: string, wanted: Loader | null, version: string | undefined, sent: SentMod[], proxied: boolean): Promise<ServerMods> {
    const loader = wanted ?? "fabric";
    const [java, loaderVersion, bySha1, bySha512] = await Promise.all([
      this.java(minecraft),
      this.loaderVersion(minecraft, loader, version),
      ...(["sha1", "sha512"] as const).map(async (algorithm) => {
        const hashes = sent.map((m) => m.hash).filter((h) => h.length === (algorithm === "sha1" ? 40 : 128));
        return hashes.length ? ((await this.ask<Record<string, Version>>(`${MODRINTH}/version_files`, { hashes, algorithm })) ?? {}) : {};
      }),
    ]);

    const leftOut: ServerMods["leftOut"] = [];
    const known = new Map<string, { version: Version; hash?: string }>();
    for (const { file, hash } of sent) {
      const found = bySha1![hash] ?? bySha512![hash];
      if (!found) leftOut.push({ file, why: "It isn't on Modrinth." });
      else if (!found.loaders.includes(loader)) leftOut.push({ file, why: `It isn't made for ${LOADERS[loader].title}.` });
      else if (!known.has(found.project_id)) known.set(found.project_id, { version: found, hash });
    }

    const about = async (ids: string[]) => {
      if (!ids.length) return [];
      return (await this.ask<{ id: string; title: string; server_side: string }[]>(`${MODRINTH}/projects?ids=${encodeURIComponent(JSON.stringify(ids))}`)) ?? [];
    };
    const projects = new Map((await about([...known.keys()])).map((p) => [p.id, p]));
    const onServer = new Set([...known.keys()].filter((id) => projects.get(id)?.server_side !== "unsupported" && !PLAYERS_ONLY.includes(id)));
    const needs = (id: string) => known.get(id)!.version.dependencies.filter((d) => d.dependency_type === "required").map((d) => d.project_id);
    // Libraries go too if nobody but mods that were left out needs them.
    const fewer = new Set(onServer);
    const optional = [...onServer].filter((id) => projects.get(id)?.server_side === "optional");
    for (let before = -1; before !== fewer.size; ) {
      before = fewer.size;
      for (const id of optional) {
        const users = [...known.keys()].filter((user) => needs(user).includes(id));
        if (users.length && !users.some((user) => fewer.has(user))) fewer.delete(id);
      }
    }
    // Not every mod tells Modrinth what it needs. One library too many does no harm, one too few stops the world.
    if ([...fewer].every((id) => LIGHT.includes(id))) for (const id of onServer) if (!fewer.has(id)) onServer.delete(id);

    // Newer than the player's is fine, and the mod for the proxy may ask for that.
    for (const id of LOADERS[loader].always) {
      const best = await this.newest(id, minecraft, loader);
      if (best) known.set(id, { version: best });
      if (known.has(id)) onServer.add(id);
    }
    const proxyProject = LOADERS[loader].proxyProject;
    if (proxied && !known.has(proxyProject)) {
      const best = await this.newest(proxyProject, minecraft, loader);
      if (!best) throw new UserError(`Worlds for Minecraft ${minecraft} can't be joined through our own address yet.`, 409);
      known.set(proxyProject, { version: best });
    }
    if (proxied) onServer.add(proxyProject);
    // Whatever a mod can't do without comes along, even if it is only meant for players.
    for (const id of onServer) {
      for (const need of needs(id)) {
        if (!need || onServer.has(need)) continue;
        if (!known.has(need)) {
          // A mod the player has works as it is, so whatever is missing there is inside it.
          const best = id === proxyProject ? await this.newest(need, minecraft, loader) : undefined;
          if (!best) continue;
          known.set(need, { version: best });
        }
        onServer.add(need); // the loop gets to this one too
      }
    }

    const files: ModFile[] = [];
    let proxyFile: string | undefined;
    for (const id of onServer) {
      const { version: v, hash } = known.get(id)!;
      const file = v.files.find((f) => hash && [f.hashes.sha1, f.hashes.sha512].includes(hash)) ?? v.files.find((f) => f.primary) ?? v.files[0]!;
      if (!file.url.startsWith("https://cdn.modrinth.com/") || !/^[^/\\\p{Cc}]+\.jar$/u.test(file.filename) || !/^[0-9a-f]{128}$/.test(file.hashes.sha512)) {
        throw new UserError(`${projects.get(id)?.title ?? file.filename} can't be put on a server.`);
      }
      if (id === proxyProject) proxyFile = file.filename;
      files.push({ file: file.filename, project: id, version: v.id, url: file.url, sha512: file.hashes.sha512 });
    }
    const titles = (ids: string[]) => ids.map((id) => projects.get(id)?.title).filter((t) => t !== undefined).sort((a, b) => a.localeCompare(b));
    return {
      minecraft, loader, loaderVersion, java, files, proxyFile,
      light: files.filter((f) => f.project === proxyProject || LIGHT.includes(f.project)).map((f) => f.file),
      server: titles([...onServer].filter((id) => id !== proxyProject)),
      playersOnly: titles([...known.keys()].filter((id) => !onServer.has(id))),
      leftOut,
    };
  }
}
