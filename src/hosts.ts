/** The computers that run worlds, and which of them are on. Without GAME_HOSTS there is one, which Pelican looks after. */
import type { Config, Host } from "./config.ts";

const PATIENCE_MS = 3_000;

export class Hosts {
  private config: Config;
  /** How long an answer counts. */
  freshMs = 8_000;
  private now: () => number;
  /** Since when each has not answered. */
  private down = new Map<number, number>();
  private checkedAt = -Infinity;
  private checking?: Promise<void>;

  constructor(config: Config, now = Date.now) {
    this.config = config;
    this.now = now;
  }

  get all(): Host[] {
    return this.config.hosts;
  }

  /** Whether a world can go anywhere else at all. */
  get several() {
    return this.all.length > 1;
  }

  /** The host behind Pelican's number for it. One that isn't listed counts as the only one. */
  find(id: number | undefined): Host | undefined {
    return this.all.find((h) => h.id === id);
  }

  isUp(id: number | undefined): boolean {
    return id === undefined || !this.down.has(id);
  }

  /** How long it has been off, or 0. */
  downFor(id: number | undefined): number {
    const since = id === undefined ? undefined : this.down.get(id);
    return since === undefined ? 0 : this.now() - since;
  }

  /** MB its awake worlds may use together. */
  room(id: number | undefined): number {
    return this.find(id)?.memory ?? this.config.maxAwakeMemory;
  }

  /** Never throws. */
  check(): Promise<void> {
    if (!this.several || this.now() - this.checkedAt < this.freshMs) return this.checking ?? Promise.resolve();
    // Nobody has to wait for one that was off already. When it is back, that shows the next time.
    this.checking ??= Promise.all(this.all.map((host) => [this.isUp(host.id), this.probe(host)] as const).map(([up, probe]) => up && probe)).then(() => {
      this.checkedAt = this.now();
      this.checking = undefined;
    });
    return this.checking;
  }

  private async probe({ id, name, url }: Host) {
    // Wings wants its token here, but any answer says that it is running. One lost packet should not count.
    const ask = () => fetch(`${url}/api/system`, { signal: AbortSignal.timeout(PATIENCE_MS) }).then((r) => r.arrayBuffer());
    const up = await ask().catch(ask).then(() => true, () => false);
    if (up === this.isUp(id)) return;
    console.log(`${name} is ${up ? "back" : "not answering"}`);
    if (up) this.down.delete(id);
    else this.down.set(id, this.now());
  }
}
