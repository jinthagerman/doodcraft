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
  };
}
