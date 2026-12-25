// Exclusive per-file Linux OFD locks. The kernel releases a lock when its holder closes or dies.
import { closeSync, openSync } from "node:fs";

const REFUSED = 3;

// Linux OFD locks survive the helper's exit. GETLK observes them without taking a lock.
const LOCK = `import fcntl, os, struct, sys
# struct flock on 64-bit Linux: two shorts, two offsets, a PID and tail padding.
flock = struct.Struct('@hhqqi4x')
request = flock.pack(fcntl.F_WRLCK, os.SEEK_SET, 0, 0, 0)
if sys.argv[1:]:
    lock_type, *_ = flock.unpack(fcntl.fcntl(3, fcntl.F_OFD_GETLK, request))
    if lock_type != fcntl.F_UNLCK:
        raise SystemExit(${REFUSED})
else:
    try:
        fcntl.fcntl(3, fcntl.F_OFD_SETLK, request)
    except BlockingIOError:
        raise SystemExit(${REFUSED})`;

function runLock(args: string[], fd: number): boolean {
	const result = Bun.spawnSync(["python3", "-I", "-c", LOCK, ...args], {
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		stdio: ["ignore", "ignore", "pipe", fd],
	});
	if (result.exitCode === 0) return true;
	if (result.exitCode === REFUSED) return false;
	throw new Error(`file lock operation failed: ${result.stderr.toString().trim()}`);
}

// Acquires an exclusive non-blocking lock on `file`, keeping its inode in place across runs.
// Returns a release callback, or null when another holder owns the lock.
export function tryLock(file: string): (() => void) | null {
	const fd = openSync(file, "a", 0o600);
	let acquired = false;
	try {
		acquired = runLock([], fd);
	} finally {
		if (!acquired) closeSync(fd);
	}
	if (!acquired) return null;
	let closed = false;
	return () => {
		if (closed) return;
		closed = true;
		closeSync(fd);
	};
}

// True when another holder owns the lock on `file`; false when unlocked or absent.
export function isLocked(file: string): boolean {
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	try {
		return !runLock(["probe"], fd);
	} finally {
		closeSync(fd);
	}
}
