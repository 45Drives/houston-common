import { SambaConfig } from "../samba/types";
import { ZFSConfig } from "../zfs/types";
import { SnapshotPolicyName } from "../../scheduler/defaultTaskConfigs";

export type EasySetupConfig = {
  zfsConfigs?: ZFSConfig[]
  sambaConfig?: SambaConfig
  smbUser?: string
  smbPass?: string
  srvrName?: string
  folderName?: string
  serverConfig?: ServerInfoConfig;
  usersAndGroups?: UsersAndGroupsConfig;
  /**
   * @deprecated Use `resetExisting`. Only an explicit `false` requests a reset;
   * `true` or unset preserves existing pools, shares and tasks.
   */
  skipClearExisting?: boolean;
  /**
   * Opt-in reset: before creating the new pool, destroy imported pools that use any
   * selected drive, remove their Samba shares (plus shares whose folder no longer
   * exists) and delete scheduler tasks that operate on those pools. Pools on
   * unselected drives and OS disks are never touched.
   */
  resetExisting?: boolean;
  /** If true, erase every configured drive before creating pools */
  wipeDrives?: boolean;
  /**
   * How much snapshot history the default snapshot tasks keep.
   * "none" skips creating snapshot tasks entirely. Defaults to "standard".
   */
  snapshotPolicy?: SnapshotPolicyName;
  /**
   * "quick" clears partition tables and filesystem/ZFS/RAID signatures only.
   * "full" additionally erases every block via NVMe format, discard, or a zero overwrite.
   * Defaults to "quick".
   */
  wipeMode?: "quick" | "full";
};

export type BackupLogEntry = {
  serverName: string;
  shareName: string;
  setupTime: string; // ISO string (formatted)
}

export type BackupLog = {
  [ipAddress: string]: BackupLogEntry;
}

export type ServerInfoConfig = {
  adminUser: string;
  adminPass: string;
  /** Opt-in hardening; root SSH is left as the OS shipped it unless this is true. */
  disableRootSSH: boolean;
  changeRootPassword?: boolean;
  newRootPass?: string;
  timezone?: string;
  setTimezone?: boolean;
  useNTP?: boolean;
};

export type UserSpec = {
  username: string;
  password: string;
  groups: string[];
  sshKey?: string;
};

export type GroupSpec = {
  name: string;
  members?: string[];
};

export type UsersAndGroupsConfig = {
  users: UserSpec[];
  groups: GroupSpec[];
};