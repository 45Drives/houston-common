export function isSafePoolName(poolName: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(poolName) && !poolName.includes("..");
}

export function isSharePathWithinPool(poolName: string, path: string): boolean {
  if (!isSafePoolName(poolName) || !/^\/[A-Za-z0-9/_-]+$/.test(path)) {
    return false;
  }
  if (!path.startsWith(`/${poolName}/`)) {
    return false;
  }
  return !path.split("/").slice(1).some((component) => component === "." || component === ".." || component === "");
}

// The simple wizard never sets serverConfig.adminUser; its Samba account is the admin.
export function resolveAdminLogin(adminUser: string | undefined, smbUser: string | undefined): string {
  return (adminUser || smbUser || "").trim();
}
