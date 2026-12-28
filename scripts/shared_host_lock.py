"""Hold the shared-host kernel lock until the calling CLI closes stdin."""

import fcntl
import os
import stat
import sys


def main() -> None:
    path = sys.argv[1]
    descriptor = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Host lock must be an owner-private regular file")
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        current = os.stat(path, follow_symlinks=False)
        if (info.st_ino, info.st_dev) != (current.st_ino, current.st_dev):
            raise ValueError("Host lock file changed")
        print("locked", flush=True)
        sys.stdin.buffer.read()
    finally:
        os.close(descriptor)


if __name__ == "__main__":
    main()
