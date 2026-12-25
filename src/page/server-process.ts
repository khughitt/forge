// The page server's per-session lock and Linux process identity.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sessionDir } from "../session/model";
import { writeAtomic } from "../store/atomic";
import { isLocked, tryLock } from "../store/lock";

const BOOT_ID = "/proc/sys/kernel/random/boot_id";
const RECORD = /^([1-9]\d*) ([0-9a-f-]{36}) (\d+)$/;
const REFUSED = 3;

// Resolve the PID to a fixed kernel handle before checking identity and signaling.
const SIGNAL = `import os, signal, sys
pid, started = sys.argv[1:]
try:
    with os.fdopen(os.pidfd_open(int(pid)), 'rb') as handle:
        with open(f'/proc/{pid}/stat') as stat:
            fields = stat.read().rsplit(')', 1)[1].split()
        if fields[19] != started:
            raise SystemExit(${REFUSED})
        signal.pidfd_send_signal(handle.fileno(), signal.SIGTERM)
except (FileNotFoundError, ProcessLookupError):
    raise SystemExit(${REFUSED})`;

function sendSignal(pid: number, started: string): boolean {
	const result = Bun.spawnSync(["python3", "-I", "-c", SIGNAL, String(pid), started], {
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		stdio: ["ignore", "ignore", "pipe"],
	});
	if (result.exitCode === 0) return true;
	if (result.exitCode === REFUSED) return false;
	throw new Error(`page server process operation failed: ${result.stderr.toString().trim()}`);
}

function startedAt(pid: number): string | null {
	const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	// The parenthesized process name can itself contain spaces and parentheses.
	const fields = stat
		.slice(stat.lastIndexOf(")") + 1)
		.trim()
		.split(/\s+/);
	return fields[0] === "Z" || fields[0] === "X" ? null : (fields[19] ?? null);
}

const bootId = (): string => readFileSync(BOOT_ID, "utf8").trim();
const pidFile = (sessionId: string): string => join(sessionDir(sessionId), "server.pid");
const portFile = (sessionId: string): string => join(sessionDir(sessionId), "server.port");
const lockFile = (sessionId: string): string => join(sessionDir(sessionId), "server.lock");

export function claimServer(sessionId: string): { publish(port: number): void; release(): void } {
	const pidPath = pidFile(sessionId);
	const portPath = portFile(sessionId);
	// Keep the lock inode in place so all starters open the same inode, even after a crash.
	const releaseLock = tryLock(lockFile(sessionId));
	if (releaseLock === null) throw new Error(`a page server is already running for session ${sessionId}`);
	return {
		publish(port) {
			const started = startedAt(process.pid);
			if (started === null) throw new Error("cannot read the page server's process start time");
			writeAtomic(portPath, new TextEncoder().encode(`${port}\n`));
			writeAtomic(pidPath, new TextEncoder().encode(`${process.pid} ${bootId()} ${started}\n`));
		},
		release() {
			try {
				rmSync(portPath, { force: true });
				rmSync(pidPath, { force: true });
			} finally {
				releaseLock();
			}
		},
	};
}

type ServerProcess = { pid: number; started: string };

function liveServer(sessionId: string): ServerProcess | null {
	try {
		const match = RECORD.exec(readFileSync(pidFile(sessionId), "utf8").trim());
		if (!match || match[2] !== bootId()) return null;
		const pid = Number(match[1]);
		const started = startedAt(pid);
		return started !== null && started === match[3] ? { pid, started } : null;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

const serverLockHeld = (sessionId: string): boolean => isLocked(lockFile(sessionId));

// The PID record is absent during startup and during cleanup under the session lock.
export function serverOwnsSession(sessionId: string): boolean {
	return liveServer(sessionId) !== null || serverLockHeld(sessionId);
}

export async function stopServer(sessionId: string, timeoutMs: number): Promise<number | null> {
	const server = liveServer(sessionId);
	if (server === null || !sendSignal(server.pid, server.started)) return null;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const current = liveServer(sessionId);
		const stillStopping =
			current === null ? serverLockHeld(sessionId) : current.pid === server.pid && current.started === server.started;
		if (!stillStopping) return server.pid;
		if (Date.now() >= deadline) throw new Error(`page server ${server.pid} did not exit within ${timeoutMs} ms`);
		await Bun.sleep(50);
	}
}
