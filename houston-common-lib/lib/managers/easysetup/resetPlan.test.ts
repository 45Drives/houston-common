import { describe, expect, it } from "vitest";
import {
  findShareNameConflicts,
  isPathWithinMountpoints,
  isResetRequested,
  taskReferencesPools,
} from "./resetPlan";

describe("Easy Setup reset scope", () => {
  it("resets only on an explicit request, honouring the legacy HCM flag", () => {
    expect(isResetRequested({})).toBe(false);
    expect(isResetRequested({ skipClearExisting: true })).toBe(false);
    expect(isResetRequested({ skipClearExisting: false })).toBe(true);
    expect(isResetRequested({ resetExisting: true })).toBe(true);
  });

  it("matches paths on component boundaries and never treats / as a pool mount", () => {
    expect(isPathWithinMountpoints("/tank/share", ["/tank"])).toBe(true);
    expect(isPathWithinMountpoints("/tank", ["/tank/"])).toBe(true);
    expect(isPathWithinMountpoints("/tank2/share", ["/tank"])).toBe(false);
    expect(isPathWithinMountpoints("/srv/share", ["/"])).toBe(false);
  });

  it("matches local pool and path parameters but not a same-named pool on a remote host", () => {
    const scrub = ["scrubConfig_pool_host=", "scrubConfig_pool_pool=tank", "scrubConfig_pool_dataset="];
    expect(taskReferencesPools(scrub, ["tank"], ["/tank"])).toBe(true);
    expect(taskReferencesPools(scrub, ["other"], ["/other"])).toBe(false);

    const remoteTarget = [
      "zfsRepConfig_sourceDataset_host=", "zfsRepConfig_sourceDataset_pool=keep",
      "zfsRepConfig_destDataset_host=backup.example", "zfsRepConfig_destDataset_pool=tank",
    ];
    expect(taskReferencesPools(remoteTarget, ["tank"], ["/tank"])).toBe(false);

    const rsync = ["rsyncConfig_local_path=/tank/data/", "rsyncConfig_target_info_host=nas"];
    expect(taskReferencesPools(rsync, ["tank"], ["/tank"])).toBe(true);
  });

  it("reports case-insensitive share clashes unless the reset removes that share", () => {
    expect(findShareNameConflicts(["Backup", "media"], ["backup", "docs"])).toEqual(["backup"]);
    expect(findShareNameConflicts(["Backup"], ["backup"], ["BACKUP"])).toEqual([]);
    expect(findShareNameConflicts(["new"], ["backup"])).toEqual([]);
  });
});
