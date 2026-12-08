export type OsFamily = "debian" | "rhel";

/** Classifies /etc/os-release by ID and ID_LIKE; mirrors parse_os_release in the script below. */
export function getOsFamily(osRelease: string): OsFamily | null {
  const values = new Map<string, string>();
  for (const line of osRelease.split(/\r?\n/)) {
    if (!line.includes("=") || line.trimStart().startsWith("#")) continue;
    const [key, ...rest] = line.split("=");
    values.set(key!.trim(), rest.join("=").trim().replace(/^["']|["']$/g, ""));
  }
  const ids = [
    (values.get("ID") ?? "").toLowerCase(),
    ...(values.get("ID_LIKE") ?? "").toLowerCase().split(/\s+/),
  ];
  if (ids.some((id) => id === "debian" || id === "ubuntu")) return "debian";
  if (ids.some((id) => ["rhel", "centos", "fedora", "rocky"].includes(id))) return "rhel";
  return null;
}

/**
 * Disables root SSH login without risking a lockout or a broken sshd config.
 *
 * - Refuses unless a non-root member of the admin group (sudo or wheel) can log in
 *   over SSH under the effective sshd policy, with a usable password or authorized key,
 *   and can run ALL commands as root via sudo (NOPASSWD, or its own unlocked password),
 *   as reported by root's `sudo -l -U`.
 * - Prefers a drop-in in /etc/ssh/sshd_config.d. When sshd does not read that
 *   directory (for example Rocky 8), edits sshd_config atomically instead.
 * - Every change is checked with `sshd -t` and `sshd -T`, and rolled back on failure.
 * - Reloads with `systemctl try-reload-or-restart`, which is a no-op when sshd is
 *   socket-activated and not running (Ubuntu 22.10+); the next start reads the new config.
 */
export const DISABLE_ROOT_SSH_SCRIPT = `
import fnmatch
import grp
import os
import pwd
import re
import stat
import subprocess
import sys

CONFIG = "/etc/ssh/sshd_config"
CONFIG_NAME = "sshd_config"
BACKUP_NAME = "sshd_config.45drives-backup"
DROPIN_DIR = "sshd_config.d"
DROPIN_NAME = "00-45drives-hardening.conf"
DROPIN_CONTENT = b"PermitRootLogin no\\n"
MARKER = "# Added by 45Drives setup: disable root SSH login"
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def parse_os_release(text):
    values = {}
    for line in text.splitlines():
        if "=" not in line or line.lstrip().startswith("#"):
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip().strip("\\"'")
    ids = [values.get("ID", "").lower()] + values.get("ID_LIKE", "").lower().split()
    if any(i in ("debian", "ubuntu") for i in ids):
        return "debian"
    if any(i in ("rhel", "centos", "fedora", "rocky") for i in ids):
        return "rhel"
    return None


def keyword(line):
    stripped = line.strip()
    if not stripped or stripped.startswith("#"):
        return ""
    return re.split(r"[\\s=]", stripped, maxsplit=1)[0].lower()


def rewrite_main_config(text):
    lines = text.splitlines(keepends=True)
    if len(lines) >= 2 and lines[0].rstrip("\\n") == MARKER and keyword(lines[1]) == "permitrootlogin" \\
            and lines[1].split()[-1].lower() == "no":
        return text
    # sshd uses the first value it sees, so the setting goes above everything else;
    # stale global PermitRootLogin lines are commented out to avoid confusion.
    out = [MARKER + "\\n", "PermitRootLogin no\\n"]
    in_match = False
    for line in lines:
        word = keyword(line)
        if word == "match":
            in_match = True
        if not in_match and word == "permitrootlogin":
            out.append("# " + line if line.endswith("\\n") else "# " + line + "\\n")
            continue
        out.append(line)
    return "".join(out)


def pattern_list_matches(entries, value):
    matched = False
    for entry in entries:
        for pattern in entry.split():
            # USER@HOST restricts the client host, which cannot be known here.
            pattern = pattern.split("@", 1)[0]
            negated = pattern.startswith("!")
            if fnmatch.fnmatchcase(value, pattern.lstrip("!")):
                if negated:
                    return False
                matched = True
    return matched


def platform():
    with open("/etc/os-release", encoding="utf-8") as handle:
        family = parse_os_release(handle.read())
    if family == "debian":
        return "ssh", "sudo"
    if family == "rhel":
        return "sshd", "wheel"
    raise RuntimeError("Cannot safely disable root SSH on an unsupported Linux distribution.")


def find_binary(*candidates):
    for candidate in candidates:
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    raise RuntimeError("Required program not found: " + candidates[0])


def run(args):
    result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise RuntimeError(" ".join(args) + " failed: " + detail)
    return result.stdout


def ensure_privsep_dir():
    # Debian/Ubuntu sshd refuses -t/-T without /run/sshd, which only exists while
    # ssh.service runs (it is absent under socket activation until the first login).
    try:
        os.mkdir("/run/sshd", 0o755)
    except FileExistsError:
        pass


def effective_config(sshd, user):
    output = run([sshd, "-T", "-C", "user=" + user + ",host=localhost,addr=127.0.0.1", "-f", CONFIG])
    values = {}
    for line in output.splitlines():
        key, _, value = line.partition(" ")
        values.setdefault(key.lower(), []).append(value.strip())
    return values


def first(values, key, default=""):
    return (values.get(key) or [default])[0].lower()


def root_login_disabled(sshd):
    return first(effective_config(sshd, "root"), "permitrootlogin") == "no"


def check_config(sshd):
    run([sshd, "-t", "-f", CONFIG])
    return root_login_disabled(sshd)


def shadow_hashes():
    hashes = {}
    with open("/etc/shadow", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            parts = line.rstrip("\\n").split(":")
            if len(parts) > 1:
                hashes[parts[0]] = parts[1]
    return hashes


def authorized_key_paths(values, user):
    paths = []
    for entry in values.get("authorizedkeysfile", [".ssh/authorized_keys"]):
        for token in entry.split():
            token = token.replace("%%", "\\0").replace("%h", user.pw_dir).replace("%u", user.pw_name)
            token = token.replace("\\0", "%")
            paths.append(token if token.startswith("/") else os.path.join(user.pw_dir, token))
    return paths


def has_authorized_key(path):
    try:
        info = os.stat(path)
    except OSError:
        return False
    return stat.S_ISREG(info.st_mode) and info.st_size > 0


def usable_password(password_hash):
    return bool(password_hash) and password_hash[0] not in "!*"


def parse_sudo_list(output):
    """Classify LC_ALL=C \`sudo -l -U user\` output: how the user can run ALL commands as root.

    Returns "nopasswd", "password" (the user's own), "otherpw" (rootpw/targetpw/runaspw)
    or None when no rule grants ALL commands as root.
    """
    section = None
    defaults = []
    best = None
    rank = {None: 0, "otherpw": 1, "password": 2, "nopasswd": 3}
    for raw in output.splitlines():
        line = raw.strip()
        if not raw[:1].isspace():
            if line.startswith("Matching Defaults entries"):
                section = "defaults"
            elif "may run the following commands" in line:
                section = "rules"
            else:
                section = None
            continue
        if section == "defaults":
            defaults.extend(item.strip() for item in line.split(",") if item.strip())
            continue
        match = re.match(r"\\(([^)]*)\\)\\s*(.*)$", line) if section == "rules" else None
        if not match:
            continue
        runas_users = [u.strip() for u in match.group(1).split(":", 1)[0].split(",")]
        if not any(u in ("ALL", "root") for u in runas_users):
            continue
        nopasswd = "!authenticate" in defaults
        other_pw = any(d in ("rootpw", "targetpw", "runaspw") for d in defaults)
        for item in match.group(2).split(","):
            item = item.strip()
            while True:
                tag = re.match(r"([A-Z_]+):\\s*|([A-Z_]+)=\\S+\\s+", item)
                if not tag:
                    break
                if tag.group(1) == "NOPASSWD":
                    nopasswd = True
                elif tag.group(1) == "PASSWD":
                    nopasswd = "!authenticate" in defaults
                item = item[tag.end():]
            if item.strip() != "ALL":
                continue
            kind = "nopasswd" if nopasswd else ("otherpw" if other_pw else "password")
            if rank[kind] > rank[best]:
                best = kind
    return best


def sudo_access(user_name):
    sudo = None
    for candidate in ("/usr/bin/sudo", "/bin/sudo"):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            sudo = candidate
            break
    if sudo is None:
        return None
    env = dict(os.environ, LC_ALL="C", LANG="C")
    result = subprocess.run([sudo, "-n", "-l", "-U", user_name], stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, universal_newlines=True, env=env)
    return parse_sudo_list(result.stdout)


def can_use_sudo(user_name, password_hash):
    # Without root SSH, the admin must be able to elevate: either sudo needs no password,
    # or it asks for the admin's own password and that password is set and unlocked.
    access = sudo_access(user_name)
    return access == "nopasswd" or (access == "password" and usable_password(password_hash))


def can_log_in(sshd, user, groups, password_hash):
    values = effective_config(sshd, user.pw_name)
    if pattern_list_matches(values.get("denyusers", []), user.pw_name):
        return False
    if values.get("allowusers") and not pattern_list_matches(values["allowusers"], user.pw_name):
        return False
    if any(pattern_list_matches(values.get("denygroups", []), g) for g in groups):
        return False
    if values.get("allowgroups") and not any(pattern_list_matches(values["allowgroups"], g) for g in groups):
        return False
    if first(values, "pubkeyauthentication", "yes") == "yes" and any(
        has_authorized_key(p) for p in authorized_key_paths(values, user)
    ):
        return True
    password_allowed = first(values, "passwordauthentication") == "yes" or (
        first(values, "kbdinteractiveauthentication") == "yes" and first(values, "usepam") == "yes"
    )
    return usable_password(password_hash) and password_allowed


def admin_logins(sshd, admin_group):
    try:
        group = grp.getgrnam(admin_group)
    except KeyError:
        return []
    all_groups = grp.getgrall()
    names = set(group.gr_mem) | {u.pw_name for u in pwd.getpwall() if u.pw_gid == group.gr_gid}
    hashes = shadow_hashes()
    usable = []
    for name in sorted(names):
        try:
            user = pwd.getpwnam(name)
        except KeyError:
            continue
        if user.pw_uid == 0 or os.path.basename(user.pw_shell or "") in ("", "nologin", "false"):
            continue
        groups = [g.gr_name for g in all_groups if name in g.gr_mem]
        try:
            groups.append(grp.getgrgid(user.pw_gid).gr_name)
        except KeyError:
            pass
        password_hash = hashes.get(name, "")
        if can_log_in(sshd, user, groups, password_hash) and can_use_sudo(name, password_hash):
            usable.append(name)
    return usable


def open_dir(parent_fd, name):
    fd = os.open(name, DIR_FLAGS, dir_fd=parent_fd)
    info = os.fstat(fd)
    if info.st_uid != 0 or info.st_mode & 0o022:
        os.close(fd)
        raise PermissionError("Unsafe SSH configuration directory: " + name)
    return fd


def read_trusted(dir_fd, name):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    try:
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != 0
            or info.st_nlink != 1
            or info.st_mode & 0o022
        ):
            raise PermissionError("Refusing to use an unsafe SSH configuration file: " + name)
        chunks = []
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
        return b"".join(chunks), info
    finally:
        os.close(fd)


def write_all(fd, data):
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def write_new(dir_fd, name, data, mode, uid=0, gid=0):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)
    try:
        os.fchown(fd, uid, gid)
        os.fchmod(fd, mode)
        write_all(fd, data)
        os.fsync(fd)
    except Exception:
        os.close(fd)
        os.unlink(name, dir_fd=dir_fd)
        raise
    os.close(fd)


def replace_atomically(dir_fd, name, data, info):
    temp = "." + name + ".45drives-" + str(os.getpid())
    write_new(dir_fd, temp, data, stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid)
    try:
        os.replace(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    except Exception:
        os.unlink(temp, dir_fd=dir_fd)
        raise
    os.fsync(dir_fd)
    for restorecon in ("/usr/sbin/restorecon", "/sbin/restorecon"):
        if os.path.isfile(restorecon):
            subprocess.run([restorecon, CONFIG], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            break


def apply_dropin(ssh_fd, sshd):
    try:
        dir_fd = open_dir(ssh_fd, DROPIN_DIR)
    except FileNotFoundError:
        return False
    try:
        try:
            existing, _ = read_trusted(dir_fd, DROPIN_NAME)
        except FileNotFoundError:
            existing = None
        if existing is not None and existing != DROPIN_CONTENT:
            raise PermissionError("Refusing to replace an existing SSH hardening drop-in with different content")
        created = existing is None
        if created:
            write_new(dir_fd, DROPIN_NAME, DROPIN_CONTENT, 0o644)
        try:
            disabled = check_config(sshd)
        except Exception:
            if created:
                os.unlink(DROPIN_NAME, dir_fd=dir_fd)
            raise
        if not disabled and created:
            # sshd does not read this directory, or an earlier setting wins; fall back.
            os.unlink(DROPIN_NAME, dir_fd=dir_fd)
        return disabled
    finally:
        os.close(dir_fd)


def apply_main_config(ssh_fd, sshd):
    original, info = read_trusted(ssh_fd, CONFIG_NAME)
    updated = rewrite_main_config(original.decode("utf-8", errors="surrogateescape"))
    updated = updated.encode("utf-8", errors="surrogateescape")
    if updated == original:
        raise RuntimeError("sshd_config already disables root login, but a Match block or other setting re-enables it.")
    try:
        write_new(ssh_fd, BACKUP_NAME, original, 0o600)
        created_backup = True
    except FileExistsError:
        created_backup = False

    def roll_back():
        replace_atomically(ssh_fd, CONFIG_NAME, original, info)
        if created_backup:
            os.unlink(BACKUP_NAME, dir_fd=ssh_fd)

    try:
        replace_atomically(ssh_fd, CONFIG_NAME, updated, info)
    except Exception:
        if created_backup:
            os.unlink(BACKUP_NAME, dir_fd=ssh_fd)
        raise
    try:
        disabled = check_config(sshd)
    except Exception:
        roll_back()
        raise
    if not disabled:
        roll_back()
        raise RuntimeError("Root SSH login is still permitted after editing sshd_config (check Match blocks); the change was rolled back.")


def main():
    service, admin_group = platform()
    sshd = find_binary("/usr/sbin/sshd", "/sbin/sshd")
    systemctl = find_binary("/usr/bin/systemctl", "/bin/systemctl")
    ensure_privsep_dir()
    if root_login_disabled(sshd):
        print("Root SSH login is already disabled.")
    else:
        admins = admin_logins(sshd, admin_group)
        if not admins:
            raise SystemExit(
                "Refusing to disable root SSH login: no non-root member of the '" + admin_group
                + "' group can both log in over SSH (usable password or authorized key) and use sudo "
                + "(with their own set, unlocked password or a NOPASSWD rule). "
                + "Create and test an administrator account first."
            )
        root_fd = os.open("/", DIR_FLAGS)
        try:
            etc_fd = open_dir(root_fd, "etc")
            try:
                ssh_fd = open_dir(etc_fd, "ssh")
                try:
                    if apply_dropin(ssh_fd, sshd):
                        method = "drop-in /etc/ssh/sshd_config.d/" + DROPIN_NAME
                    else:
                        apply_main_config(ssh_fd, sshd)
                        method = CONFIG + " (backup at /etc/ssh/" + BACKUP_NAME + ")"
                finally:
                    os.close(ssh_fd)
            finally:
                os.close(etc_fd)
        finally:
            os.close(root_fd)
        print("Disabled root SSH login via " + method + ". Administrator logins: " + ", ".join(admins))
    run([systemctl, "try-reload-or-restart", service + ".service"])


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as error:
        sys.exit(str(error))
`;
