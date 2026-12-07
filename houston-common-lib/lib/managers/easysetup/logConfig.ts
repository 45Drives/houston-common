import { EasySetupConfig, BackupLogEntry, BackupLog } from "./types";
import { server, File, Command, unwrap } from "@/index";

function safeTimestamp() {
    return new Date().toISOString().replace(/:/g, "-").replace(/\..+/, "");
}

export function makeEasySetupLogPath(ts = safeTimestamp()) {
    return `/var/log/45drives/easysetup-${ts}.log`;
}

export async function storeEasySetupConfig(config: EasySetupConfig, serverName: string) {
    const configSavePath = `/etc/45drives/simple-setup-log.json`;
    const configDir = `/etc/45drives`;
    const ipAddress = (await server.getIpAddress())._unsafeUnwrap();
    const configuredShare = config.sambaConfig?.shares?.find(
        (s) => s?.name && typeof s.name === "string"
    );
    if (!configuredShare) {
        console.error("Cannot log setup: Missing share.", { shares: config.sambaConfig?.shares });
        return false;
    }

    const newEntry: BackupLogEntry = {
        serverName,
        shareName: configuredShare.name,
        setupTime: new Date().toISOString(), // keep valid ISO for server.js Date parsing
    };
    console.log('logConfig log test');
    try {
        // Ensure /etc/45drives exists (required for create/write)
        await server.execute(new Command(["mkdir", "-p", configDir], { superuser: "require" }), true);

        const logFile = new File(server, configSavePath);

        // The file only ever describes this machine, so keys for previously held
        // IPs are stale history that getSetupInfo resurrects when a DHCP lease is
        // reused. Replace the map instead of merging into it.
        const backupLog: BackupLog = { [ipAddress]: newEntry };

        const writeResult = await logFile.write(JSON.stringify(backupLog, null, 2), {
            superuser: "require",
        });

        if (writeResult.isOk()) {
            console.log(`Backup log saved at ${configSavePath}`);
            return true;
        } else {
            console.error("Failed to write backup log:", writeResult.error.message);
            return false;
        }
    } catch (error) {
        console.error("Error saving setup config:", error);
        return false;
    }
}

/* ------------------------------------------------------------------ */
/* Console -> file logger (supports repointing + flush)                 */
/* ------------------------------------------------------------------ */

type SuperuserMode = "try" | "require";

type LoggerState = {
    activePath: string;
    queue: Promise<void>;
    original: {
        log: typeof console.log;
        info: typeof console.info;
        warn: typeof console.warn;
        error: typeof console.error;
        debug: typeof console.debug;
    };
    patched: boolean;
};

let state: LoggerState | null = null;

function safeJson(v: unknown) {
    try {
        return JSON.stringify(v);
    } catch (e) {
        return `[unserializable: ${String(e)}]`;
    }
}

const SECURE_APPEND_SCRIPT = `
import os
import re
import stat
import sys

name, line = sys.argv[1:]
if not re.fullmatch(r"easysetup-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}\\.log", name):
    raise SystemExit("Invalid setup log name")

directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open("/", directory_flags)
try:
    for component in ("var", "log"):
        child = os.open(component, directory_flags, dir_fd=fd)
        os.close(fd)
        fd = child
        info = os.fstat(fd)
        if info.st_uid != 0 or info.st_mode & stat.S_IWOTH:
            raise PermissionError("Unsafe system log directory")

    try:
        log_dir = os.open("45drives", directory_flags, dir_fd=fd)
    except FileNotFoundError:
        os.mkdir("45drives", 0o750, dir_fd=fd)
        log_dir = os.open("45drives", directory_flags, dir_fd=fd)
    os.close(fd)
    fd = log_dir
    info = os.fstat(fd)
    if info.st_uid != 0 or info.st_mode & 0o022:
        raise PermissionError("Unsafe setup log directory")

    log_fd = os.open(
        name,
        os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
        0o600,
        dir_fd=fd,
    )
    try:
        info = os.fstat(log_fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o077:
            raise PermissionError("Unsafe setup log file")
        os.fchmod(log_fd, 0o600)
        data = line.encode("utf-8")
        while data:
            data = data[os.write(log_fd, data):]
    finally:
        os.close(log_fd)
finally:
    os.close(fd)
`;

function assertSafeLogPath(path: string) {
    if (!/^\/var\/log\/45drives\/easysetup-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}\.log$/.test(path)) {
        throw new Error("Setup logs must be written to a timestamped file in /var/log/45drives.");
    }
}

function formatLine(level: string, args: unknown[]) {
    const stamp = new Date().toISOString();
    const msg = args.map((a) => (typeof a === "string" ? a : safeJson(a))).join(" ");
    return JSON.stringify({ timestamp: stamp, level: level.toLowerCase(), message: msg }) + "\n";
}

export function patchConsoleToFile(logPath: string, superuser: SuperuserMode = "try") {
    assertSafeLogPath(logPath);
    if (superuser !== "require") {
        throw new Error("Setup log writes require administrative privileges.");
    }

    if (!state) {
        const original = {
            log: console.log.bind(console),
            info: console.info.bind(console),
            warn: console.warn.bind(console),
            error: console.error.bind(console),
            debug: console.debug.bind(console),
        };

        state = {
            activePath: logPath,
            queue: Promise.resolve(),
            original,
            patched: false,
        };
    } else {
        // Repoint existing logger (important for per-run files)
        state.activePath = logPath;
    }

    if (state.patched) return;

    const s = state;

    function append(line: string) {
        s.queue = s.queue.then(async () => {
            try {
                assertSafeLogPath(s.activePath);
                const name = s.activePath.slice("/var/log/45drives/".length);
                await unwrap(server.execute(
                    new Command(["/usr/bin/python3", "-I", "-c", SECURE_APPEND_SCRIPT, name, line], {
                        superuser: "require",
                    }),
                    true
                ));
            } catch (e) {
                s.original.error("LOGGER-UNEXPECTED:", e instanceof Error ? e.message : String(e));
            }
        });
    }

    (["log", "info", "warn", "error", "debug"] as const).forEach((lvl) => {
        console[lvl] = (...args: unknown[]) => {
            (s.original as any)[lvl](...args);

            if (!shouldSkipFileLog(args)) {
                append(formatLine(lvl.toUpperCase(), args));
            }
        };
    });

    s.patched = true;
}

export async function flushConsoleFileLogger() {
    if (!state) return;
    await state.queue;
}

/**
 * Create the run log path without touching the filesystem before admin access.
 */
export function startEasySetupRunLogging(ts = safeTimestamp()) {
    const varPath = makeEasySetupLogPath(ts);
    return { ts, varPath };
}

/**
 * Start logging to a private, root-owned run log after admin access is verified.
 */
export async function promoteEasySetupRunLogging(varPath: string) {
    patchConsoleToFile(varPath, "require");
    console.log("[EasySetup] Run log (var):", varPath);
}

function shouldSkipFileLog(args: unknown[]) {
    // only filtering what gets written to the file
    const joined = args.map(a => (typeof a === "string" ? a : safeJson(a))).join(" ");

    // Drop the noisy warning(s)
    if (/sigmaRadians,\s*0\.05, is too large and will clip/i.test(joined)) return true;

    return false;
}
