import type { EasySetupConfig } from "./types";

/** What an opt-in reset will remove before the new pool is created. */
export type ResetPlan = {
  /** Imported pools that use at least one selected drive. */
  pools: string[];
  /** Registry shares inside those pools, or whose folder no longer exists. */
  shares: { name: string; path: string; reason: "in-pool" | "orphaned" }[];
  /** Scheduler tasks that operate on those pools. */
  tasks: { name: string; template: string }[];
};

/**
 * Reset is opt-in. Houston Client Manager still sends the legacy
 * `skipClearExisting: false` to ask for a clear; anything else preserves.
 */
export function isResetRequested(config: Pick<EasySetupConfig, "resetExisting" | "skipClearExisting">): boolean {
  return config.resetExisting === true || config.skipClearExisting === false;
}

/** `/` is never treated as a pool mount; it would claim every path on the server. */
export function isPathWithinMountpoints(path: string, mountpoints: string[]): boolean {
  const normalized = path.replace(/\/+$/, "") || "/";
  return mountpoints.some((mountpoint) => {
    const mp = mountpoint.replace(/\/+$/, "");
    if (!mp.startsWith("/") || mp === "") return false;
    return normalized === mp || normalized.startsWith(`${mp}/`);
  });
}

const LOCAL_HOSTS = new Set(["", "localhost", "127.0.0.1", "::1"]);

/**
 * Whether a task's flattened parameters (`asEnvKeyValues()` output) point at one of the
 * pools being destroyed. Dataset parameters on a remote host are ignored, so a replication
 * target that happens to share the pool name on another server is never matched.
 */
export function taskReferencesPools(envKeyValues: string[], pools: string[], mountpoints: string[]): boolean {
  const env = new Map<string, string>();
  for (const entry of envKeyValues) {
    const eq = entry.indexOf("=");
    if (eq > 0) env.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  const poolSet = new Set(pools);
  for (const [key, value] of env) {
    if (key.endsWith("_pool") && poolSet.has(value)) {
      const host = (env.get(`${key.slice(0, -"_pool".length)}_host`) ?? "").trim().toLowerCase();
      if (LOCAL_HOSTS.has(host)) return true;
    }
    if ((key.endsWith("local_path") || key.endsWith("filePath")) && value.startsWith("/") &&
        isPathWithinMountpoints(value, mountpoints)) {
      return true;
    }
  }
  return false;
}

/**
 * Planned share names that already exist on the server and are not being removed by a reset.
 * Comparison is case-insensitive because Samba share names are.
 */
export function findShareNameConflicts(planned: string[], existing: string[], removed: string[] = []): string[] {
  const removedSet = new Set(removed.map((name) => name.toLowerCase()));
  const remaining = new Map<string, string>();
  for (const name of existing) {
    if (!removedSet.has(name.toLowerCase())) remaining.set(name.toLowerCase(), name);
  }
  return planned.flatMap((name) => {
    const clash = remaining.get(name.toLowerCase());
    return clash === undefined ? [] : [clash];
  });
}
