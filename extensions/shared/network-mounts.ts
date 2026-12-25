/**
 * Mount-table check for paths on network filesystems (NFS, CIFS, sshfs, …).
 *
 * TypeScript counterpart of `scripts/statuspage/network_mounts.py`. It reads `/proc/mounts` and local
 * symlinks only: a dead mount hangs on `stat`, so a path on a network mount is never touched.
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** Keep in sync with `NETWORK_FS_TYPES` in `scripts/statuspage/network_mounts.py` (checked by a test). */
export const NETWORK_FS_TYPES: ReadonlySet<string> = new Set([
  "nfs", "nfs4", "cifs", "smb3", "smbfs",
  "fuse.sshfs", "fuse.rclone", "fuse.s3fs", "fuse.gcsfuse", "fuse.davfs", "fuse.glusterfs",
  "fuse.ceph", "fuse.smbnetfs", "fuse.gvfsd-fuse",
  "davfs", "glusterfs", "ceph", "9p", "autofs", "ncpfs", "afs", "coda", "lustre", "ocfs2", "gfs2",
]);

const MAX_SYMLINK_HOPS = 40;

function readMountTable(): string {
  try {
    return fs.readFileSync("/proc/mounts", "utf8");
  } catch {
    return "";
  }
}

function parseMounts(text: string): Map<string, boolean> {
  const mounts = new Map<string, boolean>();
  for (const line of text.split("\n")) {
    const [, mountpoint, fstype, options = ""] = line.trim().split(/[ \t]+/);
    if (!mountpoint || !fstype) continue;
    const decoded = mountpoint.replace(/\\([0-7]{3})/g, (_m, oct) => String.fromCharCode(parseInt(oct, 8)));
    // WSL exposes the local Windows drives as 9p with `aname=drvfs`.
    mounts.set(path.posix.normalize(decoded), NETWORK_FS_TYPES.has(fstype.toLowerCase()) && !options.includes("aname=drvfs"));
  }
  return mounts;
}

/** Return the first path on a network mount that `target` reaches (also through local symlinks), else `null`. */
export function findNetworkMount(target: string, mountTable: string = readMountTable()): string | null {
  const mounts = parseMounts(mountTable);
  if (![...mounts.values()].includes(true)) return null;
  const onNetwork = (p: string): boolean => {
    for (let cur = p; ; cur = path.posix.dirname(cur)) {
      const known = mounts.get(cur);
      if (known !== undefined) return known;
      if (cur === "/") return false;
    }
  };

  // Not `path.resolve(target)`: `link/..` must follow the symlink first, as the kernel does.
  const pending = (path.isAbsolute(target) ? target : `${process.cwd()}/${target}`).split("/");
  let cur = "/";
  let hops = 0;
  while (pending.length > 0) {
    if (onNetwork(cur)) return cur;
    const seg = pending.shift();
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      cur = path.posix.dirname(cur);
      continue;
    }
    const next = path.posix.join(cur, seg);
    if (onNetwork(next)) return next;
    let link: string;
    try {
      link = fs.readlinkSync(next);
    } catch {
      cur = next;
      continue;
    }
    if (++hops > MAX_SYMLINK_HOPS) return null;
    if (path.isAbsolute(link)) cur = "/";
    pending.unshift(...link.split("/"));
  }
  return onNetwork(cur) ? cur : null;
}
