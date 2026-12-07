import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DISABLE_ROOT_SSH_SCRIPT, getOsFamily } from "./rootSsh";

const releases = {
  ubuntu: 'ID=ubuntu\nID_LIKE=debian\nVERSION_ID="24.04"\n',
  debian: 'ID=debian\nVERSION_CODENAME=trixie\n',
  rocky8: 'ID="rocky"\nID_LIKE="rhel centos fedora"\nVERSION_ID="8.10"\n',
  unknown: 'ID=arch\n',
};

function runPython(body: string): unknown {
  const harness = `import json\nns = {"__name__": "rootssh_test"}\nexec(SCRIPT, ns)\n${body}`;
  const result = spawnSync("python3", ["-c", `SCRIPT = ${JSON.stringify(DISABLE_ROOT_SSH_SCRIPT)}\n${harness}`], {
    encoding: "utf-8",
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
}

describe("root SSH hardening", () => {
  it("maps Debian, Ubuntu and Rocky by ID/ID_LIKE in both TS and the privileged script", () => {
    expect(getOsFamily(releases.ubuntu)).toBe("debian");
    expect(getOsFamily(releases.debian)).toBe("debian");
    expect(getOsFamily(releases.rocky8)).toBe("rhel");
    expect(getOsFamily(releases.unknown)).toBeNull();
    expect(runPython(
      `print(json.dumps([ns["parse_os_release"](t) for t in ${JSON.stringify(Object.values(releases))}]))`
    )).toEqual(["debian", "debian", "rhel", null]);
  });

  it("puts PermitRootLogin no first in sshd_config without touching Match blocks, idempotently", () => {
    const original = [
      "Port 22",
      "PermitRootLogin yes",
      "#PermitRootLogin prohibit-password",
      "Match User backup",
      "    PermitRootLogin yes",
      "",
    ].join("\n");
    const [once, twice] = runPython(
      `t = ${JSON.stringify(original)}\nr = ns["rewrite_main_config"](t)\nprint(json.dumps([r, ns["rewrite_main_config"](r)]))`
    ) as [string, string];
    expect(once.split("\n")).toEqual([
      "# Added by 45Drives setup: disable root SSH login",
      "PermitRootLogin no",
      "Port 22",
      "# PermitRootLogin yes",
      "#PermitRootLogin prohibit-password",
      "Match User backup",
      "    PermitRootLogin yes",
      "",
    ]);
    expect(twice).toBe(once);
  });

  it("only counts an admin whose sudo works without root: NOPASSWD, or their own unlocked password", () => {
    const listing = (defaults: string, rules: string) =>
      `Matching Defaults entries for admin on host:\n    ${defaults}\n\n` +
      `User admin may run the following commands on host:\n    ${rules}\n`;
    const outputs = [
      listing("env_reset, mail_badpass", "(ALL : ALL) ALL"),
      listing("env_reset", "(ALL) NOPASSWD: ALL"),
      listing("env_reset", "(ALL:ALL) NOPASSWD: /usr/bin/ls"),
      listing("env_reset, rootpw", "(ALL) ALL"),
      listing("!authenticate", "(ALL) ALL"),
      listing("env_reset", "(backup) NOPASSWD: ALL"),
      "User admin is not allowed to run sudo on host.\n",
    ];
    expect(runPython(
      `print(json.dumps([ns["parse_sudo_list"](o) for o in ${JSON.stringify(outputs)}]))`
    )).toEqual(["password", "nopasswd", null, "otherpw", "nopasswd", null, null]);
    expect(runPython(
      `ns["sudo_access"] = lambda name: {"key": "password", "nopw": "nopasswd"}.get(name)\n` +
      `c = ns["can_use_sudo"]\nprint(json.dumps([c("key", "!"), c("key", "$6$x"), c("nopw", "!"), c("none", "$6$x")]))`
    )).toEqual([false, true, true, false]);
  });

  it("honours AllowUsers/DenyUsers patterns when deciding whether an admin can still log in", () => {
    expect(runPython(
      `m = ns["pattern_list_matches"]\nprint(json.dumps([m(["admin ops*"], "ops1"), m(["*", "!admin"], "admin"), m(["admin@10.0.0.*"], "admin"), m([], "admin")]))`
    )).toEqual([true, false, true, false]);
  });
});
