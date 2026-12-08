import { describe, expect, it } from "vitest";
import { isSharePathWithinPool, resolveAdminLogin } from "./safePaths";
import { resolveVDevDevicePath } from "../zfs/devicePath";
import { scopeDefaultTaskNames } from "../../scheduler/defaultTaskConfigs";

describe("Easy Setup safety helpers", () => {
  it("uses the same preferred ZFS disk path as pool creation and rejects unsafe paths", () => {
    expect(resolveVDevDevicePath({ path: "N/A", sd_path: "/dev/disk/by-id/disk-1" }))
      .toBe("/dev/disk/by-id/disk-1");
    expect(() => resolveVDevDevicePath({ path: "/dev/sda/../../sdb" }))
      .toThrow("Invalid ZFS device path");
    expect(() => resolveVDevDevicePath({ path: "N/A", sd_path: "N/A" }))
      .toThrow("Invalid ZFS device path");
  });

  it("accepts only canonical paths beneath the selected pool mountpoint", () => {
    expect(isSharePathWithinPool("tank", "/tank/storage/share")).toBe(true);
    expect(isSharePathWithinPool("tank", "/tank2/share")).toBe(false);
    expect(isSharePathWithinPool("tank", "/tank/storage/../etc")).toBe(false);
    expect(isSharePathWithinPool("tank", "/tank//storage")).toBe(false);
  });

  it("scopes generated task names by pool without changing their templates", () => {
    const tasks = [{ name: "WeeklyScrub", template: "ScrubTask" }];
    const first = scopeDefaultTaskNames(tasks, "tank");
    const second = scopeDefaultTaskNames(tasks, "archive");
    expect(first[0]?.name).toMatch(/^EasySetup_tank_[a-z0-9]+_WeeklyScrub$/);
    expect(second[0]?.name).not.toBe(first[0]?.name);
    expect(first[0]?.template).toBe("ScrubTask");
    expect(tasks[0]?.name).toBe("WeeklyScrub");
  });

  it("resolves the admin login when the simple wizard omits serverConfig.adminUser", () => {
    expect(resolveAdminLogin(undefined, " smbqa ")).toBe("smbqa");
    expect(resolveAdminLogin("", "smbqa")).toBe("smbqa");
    expect(resolveAdminLogin(" admin2 ", "smbqa")).toBe("admin2");
    expect(resolveAdminLogin(undefined, undefined)).toBe("");
  });
});
