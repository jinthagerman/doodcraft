/** Worlds made from a Modrinth modpack (.mrpack). nas/modpack-egg.yaml installs them. */
export type Loader = "neoforge";

export interface Modpack {
  /** As players find it in Prism. */
  title: string;
  version: string;
  minecraft: string;
  loader: Loader;
  java: number;
  /** One exact file, so that an update cannot lock players out or bring in something else. */
  url: string;
  sha512: string;
}

/** What a world was made from. Kept with the world, because the packs below change over time. */
export type Needs = Pick<Modpack, "title" | "version" | "minecraft" | "loader">;

interface LoaderSupport {
  title: string;
  /** The server-only mod that lets players in from Velocity, and only from there. */
  proxyMod: { url: string; sha512: string };
  proxyConfig: string;
  /** Turn it on in its settings file, or off if there is no secret. */
  acceptProxy(text: string, secret?: string): string;
}

export const LOADERS: Record<Loader, LoaderSupport> = {
  neoforge: {
    title: "NeoForge",
    proxyMod: {
      url: "https://cdn.modrinth.com/data/vDyrHl8l/versions/qiZ49HIW/proxy-compatible-forge-1.3.1.jar",
      sha512: "dba5b70fedcb0f5fdc014801ab43e6d048f24b531de8aea5b70ea223760b66ae9fba3033c2ccd9d78793b9ea2f9d3b47ae1f4caa95aa129d989f97e63636b4ab",
    },
    proxyConfig: "config/proxy-compatible-forge.toml",
    acceptProxy(text, secret) {
      const values = `enabled = ${secret !== undefined}\nmode = "MODERN"\nsecret = ${JSON.stringify(secret ?? "")}\n`;
      const lines = text.replace(/\r\n/g, "\n").split("\n");
      const start = lines.findIndex((l) => l.trim() === "[forwarding]");
      if (start < 0) return `${text.trim() ? text.trimEnd() + "\n\n" : ""}[forwarding]\n${values}`;
      let end = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
      if (end < 0) end = lines.length;
      const others = lines.slice(start + 1, end).filter((l) => !/^\s*(enabled|mode|secret)\s*=/.test(l));
      return [...lines.slice(0, start + 1), ...values.trimEnd().split("\n"), ...others, ...lines.slice(end)].join("\n");
    },
  },
};

export const fileName = (url: string) => decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));

export const COBBLEMON: Modpack = {
  title: "Cobblemon Official Modpack [NeoForge]",
  version: "1.8.4",
  minecraft: "1.21.1",
  loader: "neoforge",
  java: 21,
  url: "https://cdn.modrinth.com/data/mHMxXbIu/versions/fF4SbfGc/Cobblemon%20Official%20Modpack%20%5BNeoForge%5D%201.8.4.mrpack",
  sha512: "407a0ef9d1964564b5984aabd0c979e994b6cc4841dbf7cf47375ca1eddcfd6725d6f827b6f3b2bf9f07aa06a27e47dccc8016357840802c8df2a6d7fbfb5bcf",
};
