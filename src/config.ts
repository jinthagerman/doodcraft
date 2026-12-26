import { dirname, join } from "node:path";

/** A computer that runs worlds. */
export interface Host {
  /** Pelican's number for it. */
  id: number;
  name: string;
  /** Where doodcraft reaches Wings on it. */
  url: string;
  /** MB that awake worlds may use together. */
  memory: number;
}

export interface Config {
  pelicanUrl: string;
  appKey: string;
  clientKey: string;
  ownerId: number;
  egg: string;
  portRange: string;
  minecraftVersion: string;
  maxWorldsPerKid: number;
  maxAwakeMemory: number;
  joinHost: string;
  /** Set when players come in through the Velocity proxy. */
  proxy?: {
    /** Worlds are reached at <world>.<domain>. */
    domain: string;
    token: string;
    secret: string;
  };
  /** Where worlds that listen on every address are found by doodcraft and the proxy. */
  worldHost: string;
  /** Empty worlds go to sleep after this long. 0 for never. */
  idleMinutes: number;
  /** Where the game host reaches doodcraft, to fetch worlds that are moved here. Without it none can be. */
  ownUrl: string;
  /** Where doodcraft reaches Wings, if not at the address Pelican knows. */
  wingsUrl: string;
  /** Worlds on their way in or out are kept here for a while. */
  transferFolder: string;
  maxImportBytes: number;
  /** Empty when Pelican has only one and picks it itself. */
  hosts: Host[];
  /** Where backup-files.ts gives out the backups all hosts share. Without it they are fetched from the host that made them. */
  backupFilesUrl: string;
}

export const databasePath = (env = process.env) => env.DATABASE || "data/doodcraft.db";

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const need = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error(`${key} is not set. See .env.example.`);
    return value;
  };
  const whole = (key: string, fallback?: number) => {
    const raw = fallback === undefined ? need(key) : env[key]?.trim() || String(fallback);
    if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${key} must be a whole number above 0.`);
    return Number(raw);
  };
  if (env.ACCEPT_MINECRAFT_EULA !== "true") {
    throw new Error("Read https://aka.ms/MinecraftEULA, then set ACCEPT_MINECRAFT_EULA=true.");
  }
  const [domain, token, secret] = ["JOIN_DOMAIN", "PROXY_TOKEN", "VELOCITY_SECRET"].map((key) => env[key]?.trim() ?? "");
  if ((domain || token || secret) && !(domain && token && secret)) {
    throw new Error("Set all of JOIN_DOMAIN, PROXY_TOKEN and VELOCITY_SECRET, or none of them.");
  }
  const address = (key: string) => {
    const value = env[key]?.trim().replace(/\/+$/, "") ?? "";
    if (value && !/^https?:\/\/[^/\s]+$/.test(value)) throw new Error(`${key} must look like http://192.168.1.10:8080`);
    return value;
  };
  const hosts = (env.GAME_HOSTS?.trim() || "").split(/\s+/).filter(Boolean).map((text): Host => {
    const [, id, name, url, memory] = /^(\d+),([\w-]+),(https?:\/\/[^\s,]+?)\/*,([1-9]\d*)$/.exec(text) ?? [];
    if (!id) throw new Error("GAME_HOSTS must look like 1,game-host,http://192.168.1.20:8081,8192 with a space before the next one.");
    return { id: Number(id), name: name!, url: url!, memory: Number(memory) };
  });
  if (new Set(hosts.map((h) => h.id)).size < hosts.length) throw new Error("GAME_HOSTS has the same number twice.");
  // Otherwise a world would have another address each time it moves.
  if (hosts.length > 1 && !domain) throw new Error("More than one host in GAME_HOSTS needs JOIN_DOMAIN and the proxy.");
  if (hosts.length > 1 && !address("DOODCRAFT_URL")) throw new Error("More than one host in GAME_HOSTS needs DOODCRAFT_URL.");
  return {
    hosts,
    backupFilesUrl: address("BACKUP_FILES_URL"),
    pelicanUrl: need("PELICAN_URL").replace(/\/+$/, ""),
    appKey: need("PELICAN_APP_KEY"),
    clientKey: need("PELICAN_CLIENT_KEY"),
    ownerId: whole("PELICAN_OWNER_ID"),
    egg: env.PELICAN_EGG?.trim() || "Paper",
    portRange: env.PORT_RANGE?.trim() || "25570-25599",
    minecraftVersion: env.MINECRAFT_VERSION?.trim() || "latest",
    maxWorldsPerKid: whole("MAX_WORLDS_PER_KID", 3),
    maxAwakeMemory: whole("MAX_AWAKE_MEMORY_MB", 9216),
    joinHost: env.JOIN_HOST?.trim() || "",
    proxy: domain && token && secret ? { domain: domain.toLowerCase(), token, secret } : undefined,
    worldHost: env.WORLD_HOST?.trim() || "127.0.0.1",
    idleMinutes: env.IDLE_MINUTES?.trim() === "0" ? 0 : whole("IDLE_MINUTES", 15),
    ownUrl: address("DOODCRAFT_URL"),
    wingsUrl: address("WINGS_URL"),
    transferFolder: env.TRANSFER_FOLDER?.trim() || join(dirname(databasePath(env)), "transfers"),
    maxImportBytes: whole("MAX_IMPORT_MB", 8192) * 2 ** 20,
  };
}
