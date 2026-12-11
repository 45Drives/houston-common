import { EasySetupConfig } from "./types";
import {
  Command,
  SambaConfParser,
  SambaManagerNet,
  server,
  File,
  unwrap,
  ZFSConfig,
  CommandOptions,
  ValueError,
  Scheduler,
  SambaShareConfig,
  LocalUser
} from "@/index";
import {
  storeEasySetupConfig,
  startEasySetupRunLogging,
  promoteEasySetupRunLogging,
  flushConsoleFileLogger,
} from "./logConfig";
import { DISABLE_ROOT_SSH_SCRIPT, getOsFamily } from "./rootSsh";
import { ZFSManager } from "@/index";
import { smbconf, zfsconf } from "@/defaultconfigs";
import { okAsync } from "neverthrow";
import {
  AutomatedSnapshotTaskTemplate,
  ScrubTaskTemplate,
  generateAllDefaultConfigs,
  scopeDefaultTaskNames,
} from "@/scheduler";
import { resolveVDevDevicePath } from "../zfs/devicePath";
import { isSafePoolName, isSharePathWithinPool, resolveAdminLogin } from "./safePaths";
import {
  findShareNameConflicts,
  isPathWithinMountpoints,
  isResetRequested,
  taskReferencesPools,
  type ResetPlan,
} from "./resetPlan";

type SchedulerTask = Scheduler["taskInstances"][number];

/** A reset plan plus the live objects needed to carry it out. */
type ResetExecution = {
  plan: ResetPlan;
  shares: SambaShareConfig[];
  tasks: SchedulerTask[];
};

/** Run as `python3 -I -c <script> <path...>`; prints each path that does not exist. */
const MISSING_PATHS_SCRIPT = `
import os, sys
for p in sys.argv[1:]:
    if not os.path.lexists(p):
        print(p)
`;

// List of required Samba ports
const sambaPorts = [
  { port: 137, protocol: "udp" },
  { port: 138, protocol: "udp" },
  { port: 139, protocol: "tcp" },
  { port: 445, protocol: "tcp" },
  // Clients address the share by the server's .local name, so mDNS has to be
  // reachable too or the hostname never resolves.
  { port: 5353, protocol: "udp" },
];

const decode = (buf: Uint8Array) => new TextDecoder().decode(buf);

/** How many drives are erased concurrently in "full" mode. */
const FULL_WIPE_CONCURRENCY = 8;

/**
 * Shell helpers shared by the guard and the wipe script so both judge "is this a
 * system disk?" identically. Emits nothing on its own.
 */
const systemDiskProbe = `
set -euo pipefail

# Canonical whole-disk node for a path that may be a symlink, a partition, or a disk.
canon() {
  p=$(readlink -f -- "$1") || return 1
  [ -b "$p" ] || return 1
  type=$(lsblk -ndo TYPE -- "$p")
  if [ "$type" = "part" ]; then
    parent=$(lsblk -ndo PKNAME -- "$p")
    [ -n "$parent" ] || return 1
    p="/dev/$parent"
  fi
  printf '%s\\n' "$p"
}

# Every whole disk underneath a device, walking down through md/LVM/LUKS stacks
# so both halves of a mirrored boot device are reported, not just the array node.
holders() {
  lsblk -nrso NAME,TYPE -- "$1" | awk '$2=="disk"{print "/dev/" $1}'
}

# Resolve every disk backing a mount; inability to identify one is a hard failure.
mount_disks() {
  mp="$1"
  src=$(findmnt -nvo SOURCE --target "$mp")
  [ -n "$src" ] || { echo "No source found for mount $mp" >&2; return 1; }
  src=$(printf '%s' "$src" | sed 's/\\[.*$//')
  case "$src" in
    UUID=*|LABEL=*)
      src=$(findfs "$src") || { echo "Cannot resolve source for $mp: $src" >&2; return 1; }
      ;;
  esac
  case "$src" in
    /dev/*)
      disks=$(holders "$src") || { echo "Cannot resolve backing disks for $mp: $src" >&2; return 1; }
      [ -n "$disks" ] || { echo "No backing disks found for $mp: $src" >&2; return 1; }
      printf '%s\\n' "$disks"
      ;;
    *)
      pool=\${src%%/*}
      case "$src" in
        tmpfs|devtmpfs|proc|sysfs|cgroup|cgroup2)
          [ "$mp" != "/" ] || { echo "Root filesystem is not backed by a block device" >&2; return 1; }
          return 0
          ;;
      esac
      case "$pool" in ""|*[!A-Za-z0-9_.:-]*)
        echo "Cannot identify backing storage for $mp: $src" >&2
        return 1
        ;;
      esac
      vdevs=$(zpool list -vHPL "$pool") || { echo "Cannot inspect root pool $pool" >&2; return 1; }
      leaves=$(printf '%s\\n' "$vdevs" | awk '$1 ~ /^\\/dev\\//{print $1}')
      [ -n "$leaves" ] || { echo "No block vdevs found for root pool $pool" >&2; return 1; }
      for leaf in $leaves; do
        disks=$(holders "$leaf") || { echo "Cannot resolve root-pool vdev $leaf" >&2; return 1; }
        [ -n "$disks" ] || { echo "No backing disk found for root-pool vdev $leaf" >&2; return 1; }
        printf '%s\\n' "$disks"
      done
      ;;
  esac
}

# Disks the running OS depends on, as "<device><TAB><reason>".
system_disks() {
  for mp in / /boot /boot/efi /usr /etc /var; do
    disks=$(mount_disks "$mp") || return 1
    for d in $disks; do printf '%s\\t%s\\n' "$d" "holds $mp"; done
  done
  if [ -r /proc/swaps ]; then
    swaps=$(awk 'NR>1 && $1 ~ /^\\/dev\\//{print $1}' /proc/swaps)
    for s in $swaps; do
      disks=$(holders "$s") || { echo "Cannot resolve active swap device $s" >&2; return 1; }
      [ -n "$disks" ] || { echo "No backing disk found for active swap device $s" >&2; return 1; }
      for d in $disks; do printf '%s\\t%s\\n' "$d" "holds active swap"; done
    done
  fi
}

# Imported pools' backing disks as "<disk><TAB><pool>". Pools named in the
# space-separated RESET_POOLS are skipped: an opt-in reset is about to destroy them.
pool_members() {
  pools=$(zpool list -H -o name 2>&1) || {
    case "$pools" in
      *"no pools available"*) return 0 ;;
      *) echo "Cannot enumerate imported ZFS pools: $pools" >&2; return 1 ;;
    esac
  }
  case "$pools" in *"no pools available"*) return 0 ;; esac
  for pool in $pools; do
    case " \${RESET_POOLS:-} " in *" $pool "*) continue ;; esac
    vdevs=$(zpool list -vHPL "$pool") || { echo "Cannot inspect imported pool $pool" >&2; return 1; }
    leaves=$(printf '%s\\n' "$vdevs" | awk '$1 ~ /^\\/dev\\//{print $1}')
    for leaf in $leaves; do
      disks=$(holders "$leaf") || { echo "Cannot resolve pool vdev $leaf" >&2; return 1; }
      [ -n "$disks" ] || { echo "No backing disk found for pool vdev $leaf" >&2; return 1; }
      for d in $disks; do printf '%s\\t%s\\n' "$d" "$pool"; done
    done
  done
}

pool_disks() {
  members=$(pool_members) || return 1
  printf '%s\\n' "$members" | awk -F'\\t' 'NF==2{printf "%s\\tbelongs to imported ZFS pool '"'"'%s'"'"'\\n", $1, $2}'
}
`;

/**
 * Run as \`bash -c <script> reset-scan <devicePath...>\`.
 * Prints the name of every imported pool that uses one of the given drives, one per line.
 */
const resetPoolScanScript = `
${systemDiskProbe}
RESET_POOLS=""
members="$(pool_members)"
for arg in "$@"; do
  dev=$(canon "$arg") || continue
  for selected_disk in $(holders "$dev"); do
    printf '%s\\n' "$members" | awk -F'\\t' -v d="$selected_disk" '$1==d{print $2}'
  done
done | sort -u
`;

/**
 * Run as \`bash -c <script> disk-guard <resetPools> <devicePath...>\`, where resetPools is a
 * space-separated list of pools an opt-in reset will destroy (empty string for none).
 * Prints one \`<severity><TAB><path><TAB><reason>\` line per problem drive and nothing for clean ones.
 */
const systemDiskGuardScript = `
${systemDiskProbe}
RESET_POOLS="$1"
shift
protected="$(system_disks)"
pool_protected="$(pool_disks)"
protected="$protected
$pool_protected"

for arg in "$@"; do
  if ! dev=$(canon "$arg"); then
    printf 'missing\\t%s\\t%s\\n' "$arg" "does not resolve to a block device"
    continue
  fi

  selected_disks=$(holders "$dev")
  if [ -z "$selected_disks" ]; then
    printf 'missing\\t%s\\t%s\\n' "$arg" "no physical backing disk could be resolved"
    continue
  fi
  protected_reason=""
  for selected_disk in $selected_disks; do
    protected_reason=$(printf '%s\\n' "$protected" | awk -F'\\t' -v d="$selected_disk" '$1==d{print $2; exit}')
    if [ -n "$protected_reason" ]; then break; fi
  done
  if [ -n "$protected_reason" ]; then
    printf 'protected\\t%s\\t%s (resolves to %s)\\n' "$arg" "$protected_reason" "$dev"
    continue
  fi

  parttypes=$(lsblk -nro PARTTYPE -- "$dev" | tr 'A-Z' 'a-z')
  case "$parttypes" in
    *c12a7328-f81f-11d2-ba4b-00a0c93ec93b*)
      printf 'protected\\t%s\\t%s\\n' "$arg" "carries an EFI System Partition ($dev)"
      ;;
    *21686148-6449-6e6f-744e-656564454649*)
      printf 'protected\\t%s\\t%s\\n' "$arg" "carries a BIOS boot partition ($dev)"
      ;;
  esac
done
`;

/** Run as `bash -c <script> wipe-drive <devicePath> <quick|full>` so neither argument is interpolated into shell text. */
const wipeDriveScript = `
${systemDiskProbe}
disk="$1"
mode="$2"
method=""

# Re-checked here rather than trusting the caller: a full erase runs for hours,
# so the disk behind this path may not be the one that passed the earlier guard.
canonical=$(canon "$disk") || { echo "REFUSED: not a block device: $disk" >&2; exit 3; }
selected_disks=$(holders "$canonical")
[ -n "$selected_disks" ] || { echo "REFUSED: no physical backing disk could be resolved: $disk" >&2; exit 3; }
system_protected="$(system_disks)"
pool_protected="$(pool_disks)"
guard=""
pool_guard=""
for selected_disk in $selected_disks; do
  guard=$(printf '%s\\n' "$system_protected" | awk -F'\\t' -v d="$selected_disk" '$1==d && ($2=="holds" || ($2=="active" && $3=="swap")){print $0; exit}')
  pool_guard=$(printf '%s\\n' "$pool_protected" | awk -F'\\t' -v d="$selected_disk" '$1==d{print $0; exit}')
  if [ -n "$guard" ] || [ -n "$pool_guard" ]; then break; fi
done
if [ -n "$guard" ] || [ -n "$pool_guard" ]; then
  echo "REFUSED: $disk resolves to protected $canonical (\${guard:-$pool_guard})" >&2
  exit 3
fi

# Clear detected signatures and partition-table metadata; any failure aborts setup.
# Erase partitions first; wiping the parent GPT removes their device nodes.
devices=$(lsblk -nrpo NAME -- "$canonical" | tac)
for dev in $devices; do
  [ -b "$dev" ] || { echo "REFUSED: discovered non-block device $dev" >&2; exit 3; }
  wipefs -a -f -- "$dev"
done
sgdisk --zap-all "$canonical" >/dev/null

if [ "$mode" = "full" ]; then
  case "$canonical" in
    *nvme*)
      if nvme format "$canonical" --ses=1 --force >/dev/null 2>&1; then method="nvme-format"; fi
      ;;
  esac
  if [ -z "$method" ] && blkdiscard -f "$canonical" >/dev/null 2>&1; then method="blkdiscard"; fi
  if [ -z "$method" ] && blkdiscard "$canonical" >/dev/null 2>&1; then method="blkdiscard"; fi
  if [ -z "$method" ]; then
    # oflag=direct is unsupported on some HBAs, so probe before committing to the long write
    if dd if=/dev/zero of="$canonical" bs=4M count=1 oflag=direct status=none; then
      ddflags="oflag=direct"
    else
      ddflags=""
    fi
    dd if=/dev/zero of="$canonical" bs=64M $ddflags status=progress
    sync
    method="zero-overwrite"
  fi
  sgdisk --zap-all "$canonical" >/dev/null
elif [ "$mode" = "quick" ]; then
  method="signatures-only"
else
  echo "Invalid wipe mode: $mode" >&2
  exit 2
fi

if [ "$mode" = "quick" ]; then
  sectors=$(blockdev --getsz "$canonical")
  if [ "$sectors" -gt 32768 ]; then
    dd if=/dev/zero of="$canonical" bs=512 seek=$((sectors - 32768)) count=32768 conv=fsync status=none
  fi
fi

partprobe "$canonical" >/dev/null 2>&1 || echo "WARNING: partprobe failed for $canonical" >&2
udevadm settle >/dev/null 2>&1 || echo "WARNING: udevadm settle failed" >&2
echo "wiped ($mode/$method): $canonical"
`;

const ENSURE_SHARE_DIRECTORY_SCRIPT = `
import grp
import os
import re
import stat
import subprocess
import sys

pool, path = sys.argv[1:]
if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]*", pool) or ".." in pool:
    raise SystemExit("Invalid pool name")
root = "/" + pool
if not re.fullmatch(r"/[A-Za-z0-9/_-]+", path) or not path.startswith(root + "/"):
    raise SystemExit("Share path is outside the configured pool")
parts = path.split("/")[1:]
if any(part in ("", ".", "..") for part in parts):
    raise SystemExit("Share path is not canonical")

def zfs_property(name):
    result = subprocess.run(
        ["zfs", "get", "-H", "-o", "value", name, pool],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True,
    )
    return result.stdout.strip()

if zfs_property("mountpoint") != root or zfs_property("mounted") != "yes":
    raise SystemExit("Configured pool root is not mounted at its expected path")
if not os.path.ismount(root):
    raise SystemExit("Configured pool mountpoint is not an active filesystem mount")

group_id = grp.getgrnam("smbusers").gr_gid
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open("/", flags)
try:
    for index, component in enumerate(parts):
        try:
            child = os.open(component, flags, dir_fd=fd)
        except FileNotFoundError:
            if index == 0:
                raise
            os.mkdir(component, 0o2770, dir_fd=fd)
            child = os.open(component, flags, dir_fd=fd)
            os.fchown(child, 0, group_id)
            os.fchmod(child, 0o2770)
        os.close(fd)
        fd = child
        if not stat.S_ISDIR(os.fstat(fd).st_mode):
            raise NotADirectoryError(component)
        current_path = "/" + "/".join(parts[:index + 1])
        source = subprocess.run(
            ["findmnt", "-n", "-o", "SOURCE", "--target", current_path],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True,
        ).stdout.strip().split("[", 1)[0]
        if source != pool and not source.startswith(pool + "/"):
            raise PermissionError("Share path crosses a filesystem outside the configured pool")

    os.fchown(fd, 0, group_id)
    os.fchmod(fd, 0o2770)
finally:
    os.close(fd)
`;

const INSTALL_SSH_KEY_SCRIPT = `
import base64
import fcntl
import os
import pwd
import re
import stat
import sys

login, key = sys.argv[1:]
if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", login):
    raise SystemExit("Invalid account name")
parts = key.strip().split()
allowed = {
    "ssh-rsa",
    "ssh-ed25519",
    "ecdsa-sha2-nistp256",
    "ecdsa-sha2-nistp384",
    "ecdsa-sha2-nistp521",
    "sk-ssh-ed25519@openssh.com",
    "sk-ecdsa-sha2-nistp256@openssh.com",
}
if len(parts) < 2 or parts[0] not in allowed or not re.fullmatch(r"[A-Za-z0-9+/]+={0,2}", parts[1]):
    raise SystemExit("Unsupported or malformed OpenSSH public key")
try:
    blob = base64.b64decode(parts[1], validate=True)
except ValueError as error:
    raise SystemExit("Malformed OpenSSH public key data") from error
type_bytes = parts[0].encode("ascii")
if len(blob) < 4 + len(type_bytes) or int.from_bytes(blob[:4], "big") != len(type_bytes) or blob[4:4 + len(type_bytes)] != type_bytes:
    raise SystemExit("Public key type does not match its key data")
key_line = " ".join(parts) + "\\n"
account = pwd.getpwnam(login)
if account.pw_uid < 1000 or account.pw_uid == 65534 or not account.pw_dir.startswith("/"):
    raise SystemExit("Refusing to install a key for a system account")

directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
def open_directory(path):
    fd = os.open("/", directory_flags)
    try:
        for component in path.split("/")[1:]:
            if not component or component in (".", ".."):
                raise ValueError("Non-canonical home path")
            child = os.open(component, directory_flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except Exception:
        os.close(fd)
        raise

home_fd = open_directory(account.pw_dir)
try:
    home_info = os.fstat(home_fd)
    if not stat.S_ISDIR(home_info.st_mode) or home_info.st_uid != account.pw_uid or home_info.st_mode & 0o022:
        raise PermissionError("Account home is not privately owned by the account")
    try:
        ssh_fd = os.open(".ssh", directory_flags, dir_fd=home_fd)
    except FileNotFoundError:
        os.mkdir(".ssh", 0o700, dir_fd=home_fd)
        ssh_fd = os.open(".ssh", directory_flags, dir_fd=home_fd)
        os.fchown(ssh_fd, account.pw_uid, account.pw_gid)
        os.fchmod(ssh_fd, 0o700)
    try:
        ssh_info = os.fstat(ssh_fd)
        if ssh_info.st_uid != account.pw_uid or ssh_info.st_mode & 0o077:
            raise PermissionError("SSH directory ownership or permissions are unsafe")
        flags = os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
        key_fd = os.open("authorized_keys", flags, 0o600, dir_fd=ssh_fd)
        try:
            fcntl.flock(key_fd, fcntl.LOCK_EX)
            info = os.fstat(key_fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != account.pw_uid or info.st_nlink != 1:
                raise PermissionError("authorized_keys is not a private regular file owned by the account")
            os.fchmod(key_fd, 0o600)
            if info.st_size > 16 * 1024 * 1024:
                raise ValueError("authorized_keys is unexpectedly large")
            os.lseek(key_fd, 0, os.SEEK_SET)
            chunks = []
            remaining = info.st_size
            while remaining:
                chunk = os.read(key_fd, min(remaining, 65536))
                if not chunk:
                    break
                chunks.append(chunk)
                remaining -= len(chunk)
            existing_content = b"".join(chunks).decode("utf-8", "replace")
            existing = existing_content.splitlines()
            if key_line.rstrip("\\n") not in existing:
                os.lseek(key_fd, 0, os.SEEK_END)
                if existing_content and not existing_content.endswith("\\n"):
                    os.write(key_fd, b"\\n")
                os.write(key_fd, key_line.encode("utf-8"))
                os.fsync(key_fd)
        finally:
            os.close(key_fd)
    finally:
        os.close(ssh_fd)
finally:
    os.close(home_fd)
`;

export interface EasySetupProgress {
  message: string;
  step: number;
  total: number;
  /** Non-fatal problem. Setup continues; step/total do not advance. */
  warning?: boolean;
}

export class EasySetupConfigurator {
  sambaManager: SambaManagerNet;
  zfsManager: ZFSManager;
  commandOptions: CommandOptions;

  /** Set for the duration of applyConfig so nested steps can surface non-fatal problems. */
  private reportWarning?: (message: string) => void;

  constructor() {
    this.sambaManager = new SambaManagerNet();
    this.zfsManager = new ZFSManager();
    this.commandOptions = { superuser: "require" };
  }

  private async ensureAdminSession(): Promise<void> {
    try {
      const proc = await unwrap(
        server.execute(
          new Command(["id", "-u"], { superuser: "require" })
        )
      );
      const uid = decode(proc.stdout).trim();
      // console.log("[EasySetup] elevated uid:", uid);

      if (uid !== "0") {
        throw new Error(`Expected uid 0, got ${uid}`);
      }
    } catch (err) {
      console.error("[EasySetup] failed to obtain admin session:", err);
      throw new Error("Administrative access denied or unavailable");
    }
  }

  private async getCurrentHostname(): Promise<string> {
    const p = await unwrap(server.execute(new Command(["hostname"], { superuser: "try" }), true));
    return decode(p.stdout).trim();
  }

  private resolveServerName(config: EasySetupConfig, currentHostname: string): string {
    const desired = (config.srvrName ?? "").trim();
    if (desired) return desired;
    return (currentHostname ?? "").trim();
  }

  private validateStorageConfiguration(config: EasySetupConfig): void {
    const storage = config.zfsConfigs?.[0];
    if (!storage || !isSafePoolName(storage.pool.name)) {
      throw new ValueError("A valid ZFS pool name and configuration are required.");
    }

    const shares = config.sambaConfig?.shares ?? [];
    if (shares.length === 0 || !shares[0]) {
      throw new ValueError("At least one Samba share must be configured.");
    }
    const primaryFolder = config.folderName || shares[0].name || "backup";
    config.folderName = primaryFolder;
    const shareNamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
    const seenShareNames = new Set<string>();
    const seenSharePaths = new Set<string>();
    for (let index = 0; index < shares.length; index++) {
      const share = shares[index];
      if (!share) continue;
      const name = index === 0 ? primaryFolder : share.name || `share${index}`;
      const path = index === 0
        ? `/${storage.pool.name}/${primaryFolder}`
        : share.path || `/${storage.pool.name}/${name}`;
      if (!shareNamePattern.test(name)) {
        throw new ValueError(`Invalid Samba share name: ${name}`);
      }
      if (seenShareNames.has(name.toLowerCase())) {
        throw new ValueError(`Duplicate Samba share name: ${name}`);
      }
      if (!isSharePathWithinPool(storage.pool.name, path)) {
        throw new ValueError(`Samba share path must be a canonical path inside /${storage.pool.name}: ${path}`);
      }
      if (seenSharePaths.has(path)) {
        throw new ValueError(`Multiple Samba shares cannot use the same path: ${path}`);
      }
      seenShareNames.add(name.toLowerCase());
      seenSharePaths.add(path);
    }

    if (!config.smbUser || !/^[a-z_][a-z0-9_-]{0,31}$/.test(config.smbUser.trim())) {
      throw new ValueError("A valid Samba account name is required.");
    }
    config.smbUser = config.smbUser.trim();
    if (!config.smbPass || /[\r\n\0]/.test(config.smbPass)) {
      throw new ValueError("A Samba password without line breaks or NUL characters is required.");
    }
    if (config.serverConfig?.changeRootPassword &&
        (!config.serverConfig.newRootPass || /[\r\n\0]/.test(config.serverConfig.newRootPass))) {
      throw new ValueError("A root password without line breaks or NUL characters is required.");
    }

    const accountNamePattern = /^[a-z_][a-z0-9_-]{0,31}$/;
    const publicKeyPattern = /^(ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+[A-Za-z0-9+/]+={0,2}(?:\s+.*)?$/;
    const adminLogin = resolveAdminLogin(config.serverConfig?.adminUser, config.smbUser);
    const users = config.usersAndGroups?.users ?? [];
    const usernames = new Set<string>();
    for (const user of users) {
      const username = user.username.trim();
      if (!accountNamePattern.test(username) || usernames.has(username)) {
        throw new ValueError(`Invalid or duplicate Linux username: ${user.username}`);
      }
      if (/[\r\n\0]/.test(user.password)) {
        throw new ValueError(`Password for ${username} cannot contain line breaks or NUL characters.`);
      }
      if (user.sshKey?.trim() && !publicKeyPattern.test(user.sshKey.trim())) {
        throw new ValueError(`Unsupported or malformed SSH public key for ${username}.`);
      }
      if (username !== adminLogin && (user.groups ?? []).some((group) => ["sudo", "wheel"].includes(group))) {
        throw new ValueError(`Only the configured admin user may be added to sudo or wheel.`);
      }
      usernames.add(username);
    }
    usernames.add(config.smbUser);
    for (const group of config.usersAndGroups?.groups ?? []) {
      if (!accountNamePattern.test(group.name.trim())) {
        throw new ValueError(`Invalid Linux group name: ${group.name}`);
      }
      if (["sudo", "wheel"].includes(group.name.trim())) {
        throw new ValueError(`The built-in admin group '${group.name}' cannot be redefined.`);
      }
      for (const member of group.members ?? []) {
        if (!usernames.has(member.trim())) {
          throw new ValueError(`Group '${group.name}' references unknown user '${member}'.`);
        }
      }
    }
  }

  async applyConfig(
    config: EasySetupConfig,
    progressCallback: (progress: EasySetupProgress) => void
  ) {
    // The optional drive wipe is a real step, so the count shifts with it.
    // `total` is one past the last announced step: a step report means that step is
    // *starting*, so completion is only signalled once all work has actually finished.
    const announcedSteps = config.wipeDrives ? 11 : 10;
    const total = announcedSteps + 1;

    let stepNumber = 0;
    const report = (message: string) =>
      progressCallback({ step: ++stepNumber, total, message });

    // step 0 never matches an advance, an error (< 0) or completion (=== total)
    const reportWarning = (message: string) => {
      console.warn(`[EasySetup] ${message}`);
      progressCallback({ step: 0, total, message, warning: true });
    };
    this.reportWarning = reportWarning;
    this.zfsManager.onWarning = reportWarning;


    // Keep the intended log path in memory until administrative access is verified.
    const run = startEasySetupRunLogging();

    try {
      report("Initializing Storage Setup...");

      try {
        await this.ensureAdminSession();
        // Now that admin is available, switch logs to /var/log/45drives/...
        await promoteEasySetupRunLogging(run.varPath);
      } catch (err) {
        progressCallback({
          message: "This setup requires administrative privileges. Please reconnect with a root or sudo-capable account.",
          step: -1,
          total: -1,
        });
        console.error("[EasySetup] Admin session unavailable:", err);
        // Ensure queued log writes make it to disk before returning
        await flushConsoleFileLogger();
        return;
      }

      // Fail before the first destructive step if the OS lives on a selected drive.
      this.validateStorageConfiguration(config);
      const reset = isResetRequested(config) ? await this.buildResetPlan(config) : undefined;
      await this.assertNoSystemDisks(config, "pre-flight", reset?.plan.pools ?? []);
      await this.assertNoShareNameConflicts(config, reset?.plan.shares.map((share) => share.name) ?? []);
      const distro = await this.getLinuxDistro();
      await this.checkFirewallPrerequisites(distro);

      await this.checkRootDirectoryOwnership();

      report("Configuring SSH Security and Root Access...");
      await this.applyServerConfig(config);

      if (reset) {
        report("Removing existing pools, shares, and scheduled tasks on the selected drives...");
        await this.executeReset(reset, distro);
      } else {
        report("Preserving existing pools, shares, and scheduled tasks...");
      }

      if (config.wipeDrives) {
        report(
          config.wipeMode === "full"
            ? "Erasing the selected drives (this can take hours)..."
            : "Erasing partition tables and signatures on the selected drives..."
        );
        await this.wipeConfiguredDrives(config);
      }

      report("Updating Server Name (if changed)...");
      await this.updateHostname(config);

      report("Creating Users and Groups...");
      await this.applyUsersAndGroups(config);
      await this.applyRootSshHardening(config);

      report("Configuring ZFS Storage with available drives...");
      await this.applyZFSConfig(config);

      report("Configuring Storage Sharing...");
      await this.applySambaConfig(config);

      report("Opening Samba Port...");
      await this.applyOpenSambaPorts(distro);

      report("Scheduling Snapshot tasks...");
      await this.scheduleTasks(config);

      report("Checking Services and Storage...");

      // Post-setup verification: confirm critical services are active and pools are imported
      await this.verifyPostSetup(config);

      console.log("[EasySetup] About to write simple-setup-log.json");

      const currentHostname = await this.getCurrentHostname();
      const serverName = this.resolveServerName(config, currentHostname);

      const ok = await storeEasySetupConfig(config, serverName);
      console.log(`[EasySetup] simple-setup-log.json write ${ok ? "OK" : "FAILED"}`);

      // Every step has finished; only now is it safe to tell the UI setup is complete.
      progressCallback({ step: total, total, message: "Setup complete." });

    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Error in setupStorage:", message);
      progressCallback({ message: `Error: ${message}`, step: -1, total: -1 });
    } finally {
      await flushConsoleFileLogger();
    }

  }

  /**
   * systemd-tmpfiles refuses to canonicalize a path that crosses from a user-owned
   * directory into a root-owned one, so a bad `/` silently stops every runtime
   * directory from being created and services like smbd exit before they open a socket.
   */
  private async checkRootDirectoryOwnership() {
    try {
      const proc = await unwrap(
        server.execute(new Command(["stat", "-c", "%u %g %a", "/"], { superuser: "try" }), true)
      );
      const [uid, gid, mode] = decode(proc.stdout).trim().split(/\s+/);
      if (uid === undefined || gid === undefined || mode === undefined) return;

      const bits = parseInt(mode, 8);
      if (uid === "0" && (bits & 0o022) === 0) return;

      this.reportWarning?.(
        `The server's root directory / is owned by uid ${uid}:gid ${gid} with permissions ${mode}, ` +
          `instead of root:root 755. This blocks systemd from creating runtime directories, which can ` +
          `stop Samba and other services from starting, and lets non-root users modify the top level of ` +
          `the filesystem. Run "chown root:root / && chmod 755 /" on the server, then run setup again.`
      );
    } catch (err) {
      console.warn("[EasySetup] Could not check / ownership:", err);
    }
  }

  // Detect the Linux distro
  private async getLinuxDistro(): Promise<"rocky" | "ubuntu" | "unknown"> {
    const osReleaseFile = new File(server, "/etc/os-release");

    const exists = await osReleaseFile.exists();
    if (exists.isErr() || !exists.value) {
      return "unknown";
    }

    const readResult = await osReleaseFile.read();
    if (readResult.isErr()) {
      return "unknown";
    }

    const osRelease = readResult.value;

    if (/rocky/i.test(osRelease)) return "rocky";
    if (/ubuntu/i.test(osRelease)) return "ubuntu";

    return "unknown";
  }

  private async checkFirewallPrerequisites(distro: "rocky" | "ubuntu" | "unknown") {
    if (distro === "unknown") return;
    const rocky = distro === "rocky";
    const command = rocky ? ["firewall-cmd", "--state"] : ["ufw", "status"];
    const result = await server.execute(new Command(command, this.commandOptions), true);
    if (result.isErr()) {
      const remedy = rocky ? "Install and start firewalld" : "Install UFW and verify that ufw status works";
      throw new Error(`${remedy} before running setup. ${result.error.message}`);
    }
  }

  // Apply firewall rules
  private async applyOpenSambaPorts(distro: "rocky" | "ubuntu" | "unknown") {
    if (distro === "rocky") {
      try {
        for (const { port, protocol } of sambaPorts) {
          await unwrap(
            server.execute(
              new Command(["firewall-cmd", "--permanent", `--add-port=${port}/${protocol}`], this.commandOptions)
            )
          );
        }
        await unwrap(
          server.execute(new Command(["firewall-cmd", "--reload"], this.commandOptions))
        );
        console.log(" Samba ports opened using firewalld (Rocky).");
      } catch (err) {
        console.error(" Failed to configure firewalld:", err);
        throw new Error(`Firewall configuration failed (firewalld): ${(err as any)?.message ?? err}`);
      }
    } else if (distro === "ubuntu") {
      try {
        const allowCmds = [
          ["ufw", "allow", "137/udp"],
          ["ufw", "allow", "138/udp"],
          ["ufw", "allow", "139/tcp"],
          ["ufw", "allow", "445/tcp"],
          ["ufw", "allow", "5353/udp"],
        ];
        for (const args of allowCmds) {
          await unwrap(server.execute(new Command(args, this.commandOptions)));
        }
        await unwrap(
          server.execute(new Command(["ufw", "reload"], this.commandOptions))
        );
        console.log(" Samba ports opened using ufw (Ubuntu).");
      } catch (err) {
        console.error(" Failed to configure ufw:", err);
        throw new Error(`Firewall configuration failed (ufw): ${(err as any)?.message ?? err}`);
      }
    } else {
      console.warn(" Unsupported Linux distribution. Please configure the firewall manually.");
    }
  }

  private async scheduleTasks(config: EasySetupConfig) {
    const storageZfsConfig = config.zfsConfigs![0]!;

    const taskTemplates = [
      new AutomatedSnapshotTaskTemplate(),
      new ScrubTaskTemplate(),
    ];

    const myScheduler = new Scheduler(taskTemplates, []);

    const taskConfig = generateAllDefaultConfigs({
      storagePool: {
        poolName: storageZfsConfig.pool.name,
        datasetName: storageZfsConfig.dataset.name,
      },
      snapshotPolicy: config.snapshotPolicy,
    });

    taskConfig.tasks = scopeDefaultTaskNames(taskConfig.tasks, storageZfsConfig.pool.name);
    await myScheduler.loadTaskInstances();
    const existingNames = new Set(myScheduler.taskInstances.map((task) => task.name));
    const tasksToCreate = taskConfig.tasks.filter((task) => !existingNames.has(task.name));
    const conflicts = taskConfig.tasks
      .filter((task) => existingNames.has(task.name))
      .map((task) => task.name);
    if (conflicts.length > 0) {
      this.reportWarning?.(
        `Existing scheduler tasks were preserved and not overwritten: ${conflicts.join(", ")}.`
      );
    }
    if (tasksToCreate.length === 0) return;

    taskConfig.tasks = tasksToCreate;
    const result = await myScheduler.importTasksFromConfig(JSON.stringify(taskConfig));

    if (result.errors.length > 0) {
      console.error('Task import errors:', result.errors);
      this.reportWarning?.(
        `${result.errors.length} scheduled ${result.errors.length === 1 ? "task" : "tasks"} could not be created, ` +
          `so automatic snapshots and/or scrubs are not configured: ${result.errors.join(" ")}`
      );
    }
    if (result.imported.length > 0) {
      console.log('Tasks imported:', result.imported.join(', '));
    }
  }


  private static readonly HOSTNAME_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

  private async updateHostname(config: EasySetupConfig) {
    const desired = (config.srvrName ?? "").trim();
    if (!desired) return;

    // Validate hostname to prevent shell injection and invalid system hostnames
    if (!EasySetupConfigurator.HOSTNAME_RE.test(desired)) {
      throw new ValueError(`Invalid hostname '${desired}': must contain only letters, numbers, and hyphens, and cannot start or end with a hyphen.`);
    }

    const current = await this.getCurrentHostname();
    if (desired === current) return;

    const distro = await this.getLinuxDistro();

    // 1) Persist first (writes /etc/hostname and /etc/machine-info)
    await unwrap(server.writeHostnameFiles(desired));

    // 1b) Update /etc/hosts so services (samba, avahi) can resolve the new hostname
    await server.execute(
      new Command(
        [
          "sed", "-i",
          `s/127\\.0\\.1\\.1\\s.*/127.0.1.1\t${desired}/`,
          "/etc/hosts",
        ],
        this.commandOptions
      ),
      true
    );
    // If no 127.0.1.1 line existed, append one
    await server.execute(
      new Command(
        [
          "bash", "-c",
          `grep -q '^127\\.0\\.1\\.1' /etc/hosts || echo -e '127.0.1.1\\t${desired}' >> /etc/hosts`,
        ],
        this.commandOptions
      ),
      true
    );

    // 2) Best-effort runtime hostname without noisy DBus on Rocky
    if (distro === "ubuntu") {
      // setHostname swallows errors already; no unwrap so it won’t log failures
      await server.setHostname(desired);
    } else {
      // on Rocky, avoid hostnamectl (polkit noise); set kernel hostname directly, quietly
      await server.execute(new Command(["hostname", desired], this.commandOptions), true);
    }

    // 3) Bounce daemons that read hostname (quietly in case a unit is missing)
    await server.execute(new Command(["systemctl", "restart", "systemd-hostnamed"], this.commandOptions), true);
    await server.execute(new Command(["systemctl", "restart", "avahi-daemon"], this.commandOptions), true);
    await server.execute(new Command(["systemctl", "restart", "--no-block", "houston-broadcaster.service"], this.commandOptions), true);
  }

  private async getAdminGroupName(): Promise<"wheel" | "sudo"> {
    const osRelease = await new File(server, "/etc/os-release").read();
    const family = osRelease.isOk() ? getOsFamily(osRelease.value) : null;
    return family === "debian" ? "sudo" : "wheel";
  }

  private normalizeAdminGroup(name: string, admin: string) {
    return (name === "wheel" || name === "sudo") ? admin : name;
  }

  private async ensureShareDirectory(poolName: string, path: string) {
    await unwrap(server.execute(
      new Command(
        ["/usr/bin/python3", "-I", "-c", ENSURE_SHARE_DIRECTORY_SCRIPT, poolName, path],
        this.commandOptions
      ),
      true
    ));
  }

  /**
   * Every disk path that will be handed to `zpool create`, de-duplicated.
   */
  private collectConfiguredDiskPaths(config: EasySetupConfig): string[] {
    const zfsConfigs = config.zfsConfigs ?? [];
    if (zfsConfigs.length === 0) {
      throw new ValueError("No ZFS pool is configured; setup cannot continue.");
    }

    const paths = new Set<string>();
    for (const zfsConfig of zfsConfigs) {
      for (const vdev of zfsConfig?.pool?.vdevs ?? []) {
        for (const disk of vdev.disks ?? []) {
          paths.add(resolveVDevDevicePath(disk));
        }
      }
    }
    if (paths.size === 0) {
      throw new ValueError("No valid block devices are configured for the ZFS pool.");
    }
    return [...paths];
  }

  /**
   * Read-only preview of what an opt-in reset would remove, so the review page can show
   * the exact pools, shares and tasks the user is confirming.
   */
  async previewReset(config: EasySetupConfig): Promise<ResetPlan> {
    await this.ensureAdminSession();
    return (await this.buildResetPlan(config)).plan;
  }

  private async buildResetPlan(config: EasySetupConfig): Promise<ResetExecution> {
    const diskPaths = this.collectConfiguredDiskPaths(config);
    const scan = await unwrap(
      server.execute(
        new Command(["bash", "-c", resetPoolScanScript, "reset-scan", ...diskPaths], this.commandOptions),
        true
      )
    );
    const pools = decode(scan.stdout).split("\n").map((line) => line.trim()).filter(Boolean);
    for (const pool of pools) {
      if (!isSafePoolName(pool)) throw new Error(`The reset scan returned an unexpected pool name: ${pool}`);
    }

    const mountpoints: string[] = [];
    for (const pool of pools) {
      const proc = await unwrap(
        server.execute(new Command(["zfs", "list", "-H", "-o", "mountpoint", "-r", pool], this.commandOptions), true)
      );
      for (const line of decode(proc.stdout).split("\n")) {
        if (line.trim().startsWith("/")) mountpoints.push(line.trim());
      }
    }

    const existingShares = await unwrap(this.sambaManager.getShares());
    const missingPaths = await this.findMissingPaths(existingShares.map((share) => share.path));
    const shares: SambaShareConfig[] = [];
    const planShares: ResetPlan["shares"] = [];
    for (const share of existingShares) {
      const reason = isPathWithinMountpoints(share.path, mountpoints)
        ? "in-pool"
        : missingPaths.has(share.path) ? "orphaned" : undefined;
      if (!reason) continue;
      shares.push(share);
      planShares.push({ name: share.name, path: share.path, reason });
    }

    let tasks: SchedulerTask[] = [];
    if (pools.length > 0) {
      const scheduler = new Scheduler([], []);
      await scheduler.loadTaskInstances();
      tasks = scheduler.taskInstances.filter((task) =>
        taskReferencesPools(task.parameters.asEnvKeyValues(), pools, mountpoints)
      );
    }

    return {
      plan: {
        pools,
        shares: planShares,
        tasks: tasks.map((task) => ({ name: task.name, template: task.template.name })),
      },
      shares,
      tasks,
    };
  }

  /** Paths that definitely do not exist. A failed probe reports nothing, so nothing is treated as orphaned. */
  private async findMissingPaths(paths: string[]): Promise<Set<string>> {
    const candidates = paths.filter((path) => path.startsWith("/"));
    if (candidates.length === 0) return new Set();
    const result = await server.execute(
      new Command(["/usr/bin/python3", "-I", "-c", MISSING_PATHS_SCRIPT, ...candidates], this.commandOptions),
      true
    );
    if (result.isErr()) {
      console.warn("[EasySetup] Could not check share paths; no shares will be treated as orphaned:", result.error);
      return new Set();
    }
    return new Set(decode(result.value.stdout).split("\n").filter(Boolean));
  }

  /** Tasks first so nothing snapshots or replicates mid-destroy, then shares, then pools. */
  private async executeReset(reset: ResetExecution, distro: "rocky" | "ubuntu" | "unknown") {
    const { plan } = reset;
    console.log(
      `[EasySetup] Reset: pools=[${plan.pools.join(", ")}] ` +
        `shares=[${plan.shares.map((share) => share.name).join(", ")}] ` +
        `tasks=[${plan.tasks.map((task) => task.name).join(", ")}]`
    );

    if (reset.tasks.length > 0) {
      const result = await new Scheduler([], []).batchDeleteTasks(reset.tasks);
      if (result.errors.length > 0) {
        throw new Error(
          `Could not remove scheduled tasks for the pools being reset: ` +
            result.errors.map((error) => `${error.task} (${error.error})`).join("; ")
        );
      }
    }

    for (const share of reset.shares) {
      await this.sambaManager.closeSambaShare(share.name);
      await unwrap(this.sambaManager.removeShare(share));
    }

    if (plan.pools.length === 0) return;

    // Samba and the broadcaster hold files open on the pool; applySambaConfig restarts both.
    const sambaServices = distro === "ubuntu" ? ["smbd", "nmbd"] : ["smb", "nmb"];
    for (const svc of ["houston-broadcaster", ...sambaServices]) {
      await server.execute(new Command(["systemctl", "stop", svc], this.commandOptions), true);
    }

    try {
      for (const pool of plan.pools) {
        let lastError: unknown;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await this.zfsManager.destroyPool(pool, { force: true });
            lastError = undefined;
            break;
          } catch (err) {
            lastError = err;
            await new Promise((resolve) => setTimeout(resolve, 2000));
          }
        }
        if (lastError !== undefined) {
          const detail = lastError instanceof Error ? lastError.message : String(lastError);
          throw new Error(
            `Could not destroy pool '${pool}'; it may still be in use. Close anything using it and run setup again. ${detail}`
          );
        }
        // Best effort: removes the leftover mount directory only if it is empty. ZFS usually
        // removes it already, so a non-zero exit is expected and must not be logged.
        await server.execute(new Command(["rmdir", "--", `/${pool}`], this.commandOptions), false);
      }
    } catch (err) {
      try {
        await this.restartSambaServices();
      } finally {
        await this.restartBroadcaster();
      }
      throw err;
    }
  }

  private plannedShareNames(config: EasySetupConfig): string[] {
    const shares = config.sambaConfig?.shares ?? [];
    return shares.flatMap((share, index) => {
      if (!share) return [];
      return [index === 0 ? config.folderName! : share.name || `share${index}`];
    });
  }

  /** Setup never overwrites an existing share; a reset may first remove the ones it lists. */
  private async assertNoShareNameConflicts(config: EasySetupConfig, removedShareNames: string[]) {
    const existing = await unwrap(this.sambaManager.getShares());
    const conflicts = findShareNameConflicts(
      this.plannedShareNames(config),
      existing.map((share) => share.name),
      removedShareNames
    );
    if (conflicts.length > 0) {
      const plural = conflicts.length === 1 ? "share" : "shares";
      throw new ValueError(
        `A Samba ${plural} named ${conflicts.map((name) => `'${name}'`).join(", ")} already exists on this server, ` +
          `and setup does not overwrite existing shares. Choose a different share name and run setup again.`
      );
    }
  }

  /**
   * Refuse to touch any configured drive that backs the running OS, bootloader,
   * or any imported pool.
   *
   * The wizard only lists bay-aliased drives, so on a normal install this never
   * fires. It exists so an unusual OS location fails loudly instead of silently
   * being erased, and it is re-run immediately before `zpool create` because a
   * full wipe can leave hours between the first check and the destructive step.
   */
  private async assertNoSystemDisks(config: EasySetupConfig, stage: string, resetPools: string[] = []) {
    const diskPaths = this.collectConfiguredDiskPaths(config);

    let findings: string[];
    try {
      const proc = await unwrap(
        server.execute(
          new Command(
            ["bash", "-c", systemDiskGuardScript, "disk-guard", resetPools.join(" "), ...diskPaths],
            this.commandOptions
          ),
          true
        )
      );
      findings = decode(proc.stdout).split("\n").filter((line) => line.trim() !== "");
    } catch (err) {
      console.error(`[EasySetup] System-disk guard failed to run (${stage}):`, err);
      throw new Error(
        "Could not verify that the selected drives are safe to erase. Aborting before any destructive step."
      );
    }

    const blocked: string[] = [];
    for (const line of findings) {
      const [severity, path, reason] = line.split("\t");
      if (!severity || !path || !reason) {
        throw new Error(`The drive safety check returned an invalid result during ${stage}. Aborting.`);
      }
      if (severity === "protected" || severity === "missing") {
        blocked.push(`${path} — ${reason}`);
      } else {
        throw new Error(`The drive safety check returned an unknown result during ${stage}. Aborting.`);
      }
    }

    if (blocked.length > 0) {
      const detail = blocked.map((entry) => `  • ${entry}`).join("\n");
      console.error(`[EasySetup] ABORT (${stage}): system disks are in the storage configuration:\n${detail}`);
      throw new Error(
        `Refusing to continue: ${blocked.length} selected drive(s) are protected by the running system, ` +
          `boot configuration, or an imported ZFS pool.\n${detail}\n\n` +
          `Remove these drives from the storage configuration and run setup again.`
      );
    }
  }

  /**
   * Destroy all on-disk metadata for the configured drives so `zpool create` sees blank media.
   */
  private async wipeConfiguredDrives(config: EasySetupConfig) {
    const diskPaths = this.collectConfiguredDiskPaths(config);

    await this.assertNoSystemDisks(config, "pre-wipe");

    const mode = config.wipeMode === "full" ? "full" : "quick";
    console.log(`[EasySetup] Wiping ${diskPaths.length} drive(s) in "${mode}" mode:`, diskPaths);
    const wipeOne = async (diskPath: string) => {
      const startedAt = Date.now();
      try {
        const proc = await unwrap(
          server.execute(
            new Command(["bash", "-c", wipeDriveScript, "wipe-drive", diskPath, mode], this.commandOptions),
            true
          )
        );
        const elapsed = Math.round((Date.now() - startedAt) / 1000);
        console.log(`[EasySetup] ${decode(proc.stdout).trim()} (${elapsed}s)`);
      } catch (err) {
        console.error(`[EasySetup] Failed to wipe ${diskPath}:`, err);
        throw new Error(`Failed to wipe drive ${diskPath}. Aborting before pool creation.`);
      }
    };

    if (mode === "quick") {
      for (const diskPath of diskPaths) {
        await wipeOne(diskPath);
      }
      return;
    }

    // A full erase is bound by per-drive throughput, so overlap drives instead of serializing hours of writes.
    const queue = [...diskPaths];
    const workers = Array.from(
      { length: Math.min(FULL_WIPE_CONCURRENCY, queue.length) },
      async () => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          await wipeOne(next);
        }
      }
    );
    await Promise.all(workers);
  }

  private async poolExists(poolName: string): Promise<boolean> {
    const cmd = new Command(["zpool", "list", "-H", "-o", "name"], this.commandOptions);
    const proc = await unwrap(server.execute(cmd, true));
    const names = decode(proc.stdout)
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean);
    return names.includes(poolName);
  }


  /** Runs after users are created so an admin account from this run can satisfy the lockout check. */
  private async applyRootSshHardening(config: EasySetupConfig) {
    if (config.serverConfig?.disableRootSSH !== true) return;
    const proc = await unwrap(server.execute(
      new Command(["/usr/bin/python3", "-I", "-c", DISABLE_ROOT_SSH_SCRIPT], this.commandOptions),
      true
    ));
    console.log(`[EasySetup] ${decode(proc.stdout).trim()}`);
  }

  private async applyServerConfig(config: EasySetupConfig) {
    const serverCfg = config.serverConfig;

    if (serverCfg?.setTimezone && serverCfg.timezone) {
      await unwrap(server.execute(new Command(["timedatectl", "set-timezone", serverCfg.timezone], this.commandOptions)));
    }

    if (serverCfg?.useNTP !== false) {
      await unwrap(server.execute(new Command(["timedatectl", "set-ntp", "true"], this.commandOptions)));
    }

    if (serverCfg?.changeRootPassword && serverCfg.newRootPass) {
      if (/[\r\n\0]/.test(serverCfg.newRootPass)) {
        throw new ValueError("Root password cannot contain line breaks or NUL characters.");
      }
      const chpasswdProc = server.spawnProcess(
        new Command(["chpasswd"], this.commandOptions)
      );
      chpasswdProc.write(`root:${serverCfg.newRootPass}\n`, false);
      await unwrap(chpasswdProc.wait(true));
    }
  }

  private async ensureGroupsExist(groups: string[]) {
    for (const g of groups) {
      const exists = await server.getGroupByName(g);
      if (exists.isErr()) {
        if (exists.error.name !== "ValueError" && !/group not found/i.test(exists.error.message)) {
          throw exists.error;
        }
        await unwrap(server.createGroup(g));
      }
    }
  }

  private isNotFoundErr(e: any): boolean {
    return e?.name === "ValueError" || /User not found/i.test(String(e?.message ?? e));
  }

  private async retryGetUser(login: string, attempts = 12, delayMs = 250): Promise<LocalUser> {
    for (let i = 0; i < attempts; i++) {
      const r = await server.getUserByLogin(login, false);
      if (r.isOk()) return r.value;
      await new Promise(res => setTimeout(res, delayMs));
    }
    throw new ValueError(`User not visible after creation: ${login}`);
  }

  private async applyUsersAndGroups(config: EasySetupConfig) {
    const userGroupCfg = {
      users: config.usersAndGroups?.users ?? [],
      groups: config.usersAndGroups?.groups ?? []
    };

    if (!userGroupCfg.groups.some(g => g.name === "smbusers")) {
      userGroupCfg.groups.push({ name: "smbusers", members: [] });
    }

    // ADD SMB USER BEFORE VALIDATION
    if (config.smbUser && config.smbPass &&
        !userGroupCfg.users.some(u => u.username.trim() === config.smbUser)) {
      userGroupCfg.users.push({
        username: config.smbUser,
        password: config.smbPass,
        groups: ["smbusers"],
      });
    }

    const accountNamePattern = /^[a-z_][a-z0-9_-]{0,31}$/;
    userGroupCfg.users = userGroupCfg.users.map((user) => {
      const username = user.username.trim();
      if (!accountNamePattern.test(username)) {
        throw new ValueError(`Invalid Linux username: ${user.username}`);
      }
      if (/[\r\n\0]/.test(user.password)) {
        throw new ValueError(`Password for ${username} cannot contain line breaks or NUL characters.`);
      }
      if (user.sshKey && /[\r\n\0]/.test(user.sshKey.trim())) {
        throw new ValueError(`SSH key for ${username} must be a single line.`);
      }
      return { ...user, username };
    });
    for (const group of userGroupCfg.groups) {
      if (!accountNamePattern.test(group.name.trim())) {
        throw new ValueError(`Invalid Linux group name: ${group.name}`);
      }
      if (["sudo", "wheel"].includes(group.name.trim())) {
        throw new ValueError(`The built-in admin group '${group.name}' cannot be redefined.`);
      }
      group.name = group.name.trim();
    }

    // Validate members exist
    const declaredUsers = new Set(userGroupCfg.users.map(u => u.username));
    for (const g of userGroupCfg.groups) {
      for (const m of g.members ?? []) {
        if (!declaredUsers.has(m.trim())) throw new ValueError(`Group '${g.name}' references unknown user '${m}'`);
      }
    }

    const adminGroup = await this.getAdminGroupName();

    userGroupCfg.groups = userGroupCfg.groups.map(g => ({
      ...g,
      name: this.normalizeAdminGroup(g.name, adminGroup),
    }));

    // Map: user -> groups (from group objects)
    const groupsByUser = new Map<string, Set<string>>();
    for (const g of userGroupCfg.groups) {
      for (const m of g.members ?? []) {
        const username = m.trim();
        if (!groupsByUser.has(username)) groupsByUser.set(username, new Set());
        groupsByUser.get(username)!.add(g.name);
      }
    }

    for (const u0 of userGroupCfg.users) {
      const username = u0.username.trim();
      const u = { ...u0, username };

      // First, try to get
      const got = await server.getUserByLogin(u.username, false);
      let userObj: LocalUser;
      let createdNewUser = false;

      if (got.isOk()) {
        userObj = got.value;
      } else if (this.isNotFoundErr(got.error)) {
        const added = await server.addUser({ login: u.username });

        if (added.isOk()) {
          userObj = added.value;
          createdNewUser = true;
        } else if (this.isNotFoundErr(added.error)) {
          userObj = await this.retryGetUser(u.username, 20, 200);
          createdNewUser = true;
        } else {
          throw added.error;
        }
      } else {
        throw got.error;
      }

      if (userObj.uid < 1000 || userObj.uid === 65534) {
        throw new ValueError(`Refusing to configure system account '${u.username}' (uid ${userObj.uid}).`);
      }

      if (createdNewUser && u.password) {
        await unwrap(server.changePassword(userObj, u.password));
      }

      const normalizedUserGroups = (u.groups ?? []).map(g => this.normalizeAdminGroup(g, adminGroup));
      const finalGroupsSet = new Set<string>(["smbusers", ...normalizedUserGroups]);
      for (const g of (groupsByUser.get(u.username) ?? [])) finalGroupsSet.add(g);

      const finalGroups = [...finalGroupsSet] as [string, ...string[]];
      await this.ensureGroupsExist(finalGroups);
      await unwrap(server.addUserToGroups(userObj, ...finalGroups));

      const idOut = await unwrap(server.execute(new Command(["id", "-nG", u.username], this.commandOptions)));
      console.log(`${u.username} groups: ${new TextDecoder().decode(idOut.stdout).trim()}`);
    }

    // SSH keys 
    for (const u of userGroupCfg.users) {
      if (!u.sshKey?.trim()) continue;
      await unwrap(server.execute(
        new Command(
          ["/usr/bin/python3", "-I", "-c", INSTALL_SSH_KEY_SCRIPT, u.username, u.sshKey.trim()],
          this.commandOptions
        ),
        true
      ));
    }
  }

  private async applyZFSConfig(config: EasySetupConfig) {
    const storageZfsConfig = config!.zfsConfigs![0]!;

    await this.assertNoSystemDisks(config, "pre-pool-create");

    await this.zfsManager.createPool(storageZfsConfig.pool, storageZfsConfig.poolOptions);
    await this.zfsManager.addDataset(
      storageZfsConfig.pool.name,
      storageZfsConfig.dataset.name,
      storageZfsConfig.datasetOptions
    );
    for (const extra of storageZfsConfig.additionalDatasets ?? []) {
      await this.zfsManager.addDataset(
        storageZfsConfig.pool.name,
        extra.dataset.name,
        extra.datasetOptions
      );
    }

  }

  private withSmbusersSemantics(share: SambaShareConfig): SambaShareConfig {
    // If per-share valid users were configured in the wizard, preserve them;
    // otherwise default to the entire smbusers group.
    const validUsers = share.advancedOptions?.["valid users"] || "@smbusers";
    return {
      ...share,
      // typed boolean that maps to "inherit permissions = yes"
      inheritPermissions: true,
      // free-form samba options live here:
      advancedOptions: {
        ...(share.advancedOptions ?? {}),
        "valid users": validUsers,
        "inherit acls": "yes",
        "force group": "smbusers",
        "create mask": "0660",
        "directory mask": "2770",
        // optional hard guarantees:
        // "force create mode": "0660",
        // "force directory mode": "2770",
      }

      /* advancedOptions: {
        ...(share.advancedOptions ?? {}),
        // keep files/dirs in smbusers
        "force group": "smbusers",
        // typical group-writable defaults
        "create mask": "0660",
        "directory mask": "2770",
        // optional (stronger than masks): uncomment to force bits
        // "force create mode": "0664",
        // "force directory mode": "2775",
        
        // ensure Samba respects/propagates default ACLs
        "inherit acls": "yes",
        // (Optional, for NT ACLs/xattrs:)
        // "vfs objects": "acl_xattr",
        // "map acl inherit": "yes",
      }, */
    };
  }

  /** A unit whose start job is queued behind a slow dependency would otherwise block forever. */
  private enableNowCommand(svc: string) {
    return new Command(["timeout", "120s", "systemctl", "enable", "--now", svc], this.commandOptions);
  }

  private async verifyPostSetup(config: EasySetupConfig) {
    const distro = await this.getLinuxDistro();
    const sambaServices = distro === "ubuntu" ? ["smbd"] : ["smb"];
    const criticalServices = [...sambaServices, "houston-broadcaster"];

    await this.ensureSambaRuntimeDirs();

    for (const svc of criticalServices) {
      let status = "";
      try {
        const result = await unwrap(
          server.execute(new Command(["systemctl", "is-active", svc], this.commandOptions), false)
        );
        status = decode(result.stdout).trim();
      } catch (err) {
        console.warn(`[EasySetup] Could not inspect service ${svc}; attempting recovery:`, err);
      }

      if (status === "active") continue;
      try {
        await unwrap(server.execute(this.enableNowCommand(svc)));
      } catch (err) {
        throw new Error(`Required service ${svc} could not be started: ${String(err)}`);
      }
      const restarted = await unwrap(
        server.execute(new Command(["systemctl", "is-active", svc], this.commandOptions), false)
      );
      status = decode(restarted.stdout).trim();
      if (status !== "active") {
        throw new Error(`Required service ${svc} is still not active after restart (status: ${status || "unknown"}).`);
      }
    }

    // Verify ZFS pools are imported and share paths exist
    for (const zfsConfig of config.zfsConfigs ?? []) {
      const poolName = zfsConfig.pool.name;
      if (!await this.poolExists(poolName)) {
        console.error(`[EasySetup] ZFS pool '${poolName}' is not imported after setup!`);
        throw new Error(`ZFS pool '${poolName}' failed to import after creation.`);
      }
    }

    for (let index = 0; index < (config.sambaConfig?.shares ?? []).length; index++) {
      const share = config.sambaConfig!.shares[index];
      if (!share) continue;
      const name = index === 0 ? config.folderName! : share.name || `share${index}`;
      const path = index === 0 ? `/${config.zfsConfigs![0]!.pool.name}/${config.folderName!}`
        : share.path || `/${config.zfsConfigs![0]!.pool.name}/${name}`;
      const result = await unwrap(
        server.execute(new Command(["test", "-d", path], this.commandOptions), false)
      );
      if (!result.succeeded()) {
        throw new Error(`Configured Samba directory is missing: ${path}`);
      }
    }

    console.log("[EasySetup] Post-setup verification passed.");
  }

  /**
   * /run is tmpfs and Samba's runtime dirs come from tmpfiles at boot, so smbd exits
   * 255 ("Failed to create pipe directory /run/samba/ncalrpc") on any box where samba
   * was installed after the last reboot.
   */
  private async ensureSambaRuntimeDirs() {
    const script = [
      `set -euo pipefail`,
      `for f in /usr/lib/tmpfiles.d/samba.conf /etc/tmpfiles.d/samba.conf; do`,
      `  if [ -f "$f" ]; then systemd-tmpfiles --create "$f"; fi`,
      `done`,
      `mkdir -p /run/samba/ncalrpc /run/samba/msg.lock /run/samba/private`,
      `chmod 755 /run/samba /run/samba/ncalrpc`,
      `chmod 700 /run/samba/msg.lock /run/samba/private`,
      `if command -v restorecon >/dev/null 2>&1; then restorecon -R /run/samba; fi`,
    ].join("\n");

    await server.execute(new Command(["bash", "-c", script], this.commandOptions), true);
  }

  /** Bring Samba and the broadcaster back up without re-running the whole wizard. */
  async restartFailedServices() {
    await this.ensureSambaRuntimeDirs();
    try {
      await this.restartSambaServices();
    } finally {
      await this.restartBroadcaster();
    }
  }

  private async restartSambaServices() {
    const distro = await this.getLinuxDistro();
    const services = distro === "ubuntu" ? ["smbd", "nmbd"] : ["smb", "nmb"];

    await this.ensureSambaRuntimeDirs();

    for (const svc of services) {
      try {
        await unwrap(server.execute(new Command(["systemctl", "enable", "--now", svc], this.commandOptions)));
        await unwrap(server.execute(new Command(["systemctl", "restart", svc], this.commandOptions)));
      } catch (err) {
        const msg = String((err as any)?.message ?? err);
        if (/nmbd?\.service.*not found/i.test(msg) || /Unit nmb.*could not be found/i.test(msg)) {
          console.warn(` ${svc} missing; continuing without it.`);
        } else {
          throw err;
        }
      }
    }
  }

  private async applySambaConfig(config: EasySetupConfig) {
    if (!config.smbUser) throw new ValueError("config.smbUser is undefined!");
    if (!config.smbPass) throw new ValueError("config.smbPass is undefined!");
    if (!config.sambaConfig) throw new ValueError("config.sambaConfig is undefined!");
    if (!config.folderName) {
      config.folderName = config.sambaConfig?.shares?.[0]?.name ?? "backup"; // fallback
    }
    await unwrap(this.sambaManager.setUserPassword(config.smbUser, config.smbPass));
    await unwrap(this.sambaManager.editGlobal(config.sambaConfig.global));

    // Ensure config includes 'include registry'
    await unwrap(
      this.sambaManager
        .checkIfSambaConfIncludesRegistry("/etc/samba/smb.conf")
        .andThen((includesRegistry) =>
          includesRegistry
            ? okAsync({})
            : this.sambaManager.patchSambaConfIncludeRegistry("/etc/samba/smb.conf")
        )
    );

    // Apply shares
    const shares = config.sambaConfig.shares ?? [];
    const existingShares = await unwrap(this.sambaManager.getShares());
    const poolName = config.zfsConfigs![0]!.pool.name;
    for (let i = 0; i < shares.length; i++) {
      const raw = shares[i];
      if (!raw) continue; // narrow: from (SambaShareConfig | undefined) to SambaShareConfig

      const primaryPath = `/${poolName}/${config.folderName!}`;

      // Build a concrete share object: primary share uses folderName/pool path;
      // additional shares must have their own path pre-set or get a derived default.
      let share: SambaShareConfig = {
        ...raw,
        ...(i === 0 && config.folderName
          ? { name: config.folderName, path: primaryPath, readOnly: false }
          : {
              name: raw.name || `share${i}`,
              path: raw.path || `/${poolName}/${raw.name || `share${i}`}`,
            }),
      };

      // enforce group semantics via advancedOptions
      share = this.withSmbusersSemantics(share);
      if (!isSharePathWithinPool(poolName, share.path)) {
        throw new ValueError(`Samba share path must stay inside /${poolName}: ${share.path}`);
      }

      await this.ensureShareDirectory(poolName, share.path);
      const matchingShare = existingShares.find(
        (existing) => existing.name.toLowerCase() === share.name.toLowerCase()
      );
      if (matchingShare && matchingShare.name !== share.name) {
        throw new ValueError(`A Samba share named '${matchingShare.name}' conflicts with '${share.name}'.`);
      }
      if (matchingShare) {
        throw new ValueError(
          `A Samba share named '${matchingShare.name}' already exists; setup does not overwrite existing shares.`
        );
      }
      await unwrap(this.sambaManager.addShare(share));
    }

    try {
      await this.restartSambaServices();
    } finally {
      await this.restartBroadcaster();
    }
  }

  /**
   * Registration normally happens over HTTP from the desktop client, which needs the
   * broadcaster up. If it is down the server bootstraps in stock mode forever, so seed
   * the app config locally instead.
   */
  private async registerStorageWizardApp() {
    const script = [
      "import json, os, datetime",
      'p = "/etc/45drives/houston-apps.json"',
      "os.makedirs(os.path.dirname(p), exist_ok=True)",
      "try:",
      "    with open(p) as f:",
      "        cfg = json.load(f)",
      "except Exception:",
      "    cfg = {}",
      "if not isinstance(cfg, dict):",
      "    cfg = {}",
      'apps = cfg.get("apps")',
      "if not isinstance(apps, list):",
      "    apps = []",
      'if "storage-wizard" not in apps:',
      '    apps.append("storage-wizard")',
      'cfg["apps"] = apps',
      'settings = cfg.get("settings")',
      "if not isinstance(settings, dict):",
      "    settings = {}",
      'settings.setdefault("http_port", 80)',
      'settings.setdefault("https_port", 443)',
      'settings.setdefault("bcast_port", 9095)',
      'settings.setdefault("manage_nginx", True)',
      'settings.setdefault("manage_firewall", True)',
      'cfg["settings"] = settings',
      'registered = cfg.get("registered_at")',
      "if not isinstance(registered, dict):",
      "    registered = {}",
      'registered.setdefault("storage-wizard", datetime.datetime.utcnow().isoformat() + "Z")',
      'cfg["registered_at"] = registered',
      'tmp = p + ".tmp"',
      'with open(tmp, "w") as f:',
      "    json.dump(cfg, f, indent=2)",
      "os.replace(tmp, p)",
    ].join("\n");

    try {
      await unwrap(
        server.execute(new Command(["python3", "-c", script], this.commandOptions), true)
      );
      console.log("[EasySetup] Registered storage-wizard in /etc/45drives/houston-apps.json");
    } catch (err) {
      console.warn("[EasySetup] Could not register storage-wizard app:", err);
    }
  }

  /** stopServicesUsingPool() takes the broadcaster down; bring it back once the pool and shares exist. */
  private async restartBroadcaster() {
    // Must precede the restart: the bootstrap unit reads this file at start, and an empty
    // app list sends it down the stock/discovery-only path.
    await this.registerStorageWizardApp();

    try {
      await unwrap(
        server.execute(
          new Command(["systemctl", "enable", "houston-broadcaster"], this.commandOptions),
          true
        )
      );
      // --no-block: the unit is ordered After=bootstrap-houston-broadcaster.service, whose
      // first-run job can take minutes. Waiting on it stalls the whole wizard.
      await unwrap(
        server.execute(
          new Command(["systemctl", "restart", "--no-block", "houston-broadcaster"], this.commandOptions),
          true
        )
      );
    } catch (err) {
      console.warn("[EasySetup] Could not start houston-broadcaster:", err);
    }
  }


  static async loadConfig(): Promise<EasySetupConfig | null> {
    return SambaConfParser()
      .apply(smbconf)
      .map((sambaConfig): EasySetupConfig => {
        return {
          sambaConfig,
          zfsConfigs: zfsconf as ZFSConfig[],
        };
      })
      .unwrapOr(null);
  }

}