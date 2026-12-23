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
  return {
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
  };
}
