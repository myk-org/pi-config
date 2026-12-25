#!/usr/bin/env python3
"""Preview a local file or folder in the browser: ``httpd.py <file-or-folder>`` prints its URL.

The server runs in the background, on this machine only, and stops by itself when nobody used it for hours.
"""

import argparse
import functools
import http.server
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import quote

IDLE_STOP_SECONDS = 12 * 3600


def serve(directory: str, bind: str) -> None:
    """Serve ``directory`` on a free port. The first line of the output is the port."""
    last_used = time.monotonic()

    class Handler(http.server.SimpleHTTPRequestHandler):
        def handle(self) -> None:
            nonlocal last_used
            last_used = time.monotonic()
            super().handle()

        def log_message(self, *_args: object) -> None:
            """Nobody reads a request log, and its hidden file would grow while the server runs."""

    # Threads: a browser opens spare connections, and one of them would block a single-threaded server.
    server = http.server.ThreadingHTTPServer((bind, 0), functools.partial(Handler, directory=directory))

    def stop_when_idle() -> None:
        while time.monotonic() - last_used < IDLE_STOP_SECONDS:
            time.sleep(60)
        server.shutdown()

    threading.Thread(target=stop_when_idle, daemon=True).start()
    print(server.server_address[1], flush=True)
    server.serve_forever()


def start(target: Path, bind: str) -> str:
    """Start the server in the background and return the URL of ``target``."""
    # A file, not a pipe: a full pipe that nobody reads would block the running server.
    with tempfile.TemporaryFile("w+") as errors:
        process = subprocess.Popen(
            [sys.executable, __file__, str(target), "--bind", bind, "--foreground"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=errors,
            text=True,
            start_new_session=True,
        )
        port = process.stdout.readline().strip() if process.stdout else ""
        if not port:
            process.wait()
            errors.seek(0)
            reason = errors.read().strip().splitlines() or [f"exit code {process.returncode}"]
            raise RuntimeError(f"the preview server did not start: {reason[-1]}")
    return f"http://localhost:{port}/{'' if target.is_dir() else quote(target.name)}"


def main() -> None:
    parser = argparse.ArgumentParser(description="Preview a local file or folder in the browser.")
    parser.add_argument("target", type=Path, help="File or folder to show")
    parser.add_argument("--bind", default="127.0.0.1", help="Address to bind (default: 127.0.0.1)")
    parser.add_argument("--foreground", action="store_true", help="Serve in this process; prints the port")
    args = parser.parse_args()
    target = args.target.resolve()
    if not target.exists():
        parser.error(f"{args.target} does not exist")
    if args.foreground:
        serve(str(target if target.is_dir() else target.parent), args.bind)
        return
    try:
        print(start(target, args.bind))
    except (OSError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
