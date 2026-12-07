import { VDevDisk } from "./types";

const DEVICE_PATH_RE = /^\/dev\/[A-Za-z0-9._/-]+$/;

export function resolveVDevDevicePath(disk: VDevDisk): string {
  const path = disk.path && disk.path !== "N/A" ? disk.path : disk.sd_path;
  if (!path || path === "N/A" || !DEVICE_PATH_RE.test(path) ||
      path.split("/").slice(1).some((component) => component === "." || component === ".." || component === "")) {
    throw new Error(`Invalid ZFS device path: ${path ?? "(missing)"}`);
  }
  return path;
}
