"""Private scan endpoint. Objects are temporary and responses carry only a verdict."""
import hmac
import json
import os
import socket
import struct
import subprocess
import tempfile
import threading
import time
from email.utils import parsedate_to_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from format_policy import MAX_BYTES, Unsupported, extension, is_supported

TOKEN = os.environ["MALWARE_SCANNER_TOKEN"]
if len(TOKEN) < 32:
    raise RuntimeError("MALWARE_SCANNER_TOKEN must have at least 32 characters.")
ORIGIN = os.environ["SCAN_STORAGE_ORIGIN"].rstrip("/")
SOURCE_PREFIX = "/storage/v1/object/sign/" + os.environ.get("SCAN_STORAGE_BUCKET", "droplink") + "/temp/"
CLAMD_PORT = int(os.environ.get("CLAMD_PORT", "3310"))
SCAN_SLOTS = threading.BoundedSemaphore(2)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def fetch_file(source, expected, path):
    url = urlsplit(source)
    origin = url.scheme + "://" + url.netloc
    query = parse_qs(url.query)
    if (origin != ORIGIN or url.scheme != "https" or url.fragment or not url.path.startswith(SOURCE_PREFIX)
        or ".." in url.path or "%" in url.path or "\\" in url.path
        or set(query) != {"token"} or len(query["token"]) != 1):
        raise ValueError("Unexpected storage link.")
    deadline = time.monotonic() + 45
    request = Request(source, headers={"Accept-Encoding": "identity"})
    with build_opener(NoRedirect).open(request, timeout=12) as remote, path.open("wb") as output:
        received = 0
        while chunk := remote.read(131_072):
            received += len(chunk)
            if received > expected or time.monotonic() > deadline:
                raise OSError("Storage download exceeded its size or time limit.")
            output.write(chunk)
    if received != expected:
        raise OSError("Storage download size was incorrect.")


def clamd_reply(connection):
    result = bytearray()
    while len(result) <= 4096:
        chunk = connection.recv(1024)
        if not chunk:
            break
        if b"\0" in chunk:
            result.extend(chunk.split(b"\0", 1)[0])
            return result.decode("utf-8", errors="replace")
        result.extend(chunk)
    raise OSError("Unexpected scanner response.")


def ensure_fresh_database():
    with socket.create_connection(("127.0.0.1", CLAMD_PORT), timeout=5) as connection:
        connection.sendall(b"zVERSION\0")
        parts = clamd_reply(connection).split("/", 2)
    if len(parts) != 3 or not parts[1].isdigit():
        raise OSError("Scanner signatures are unavailable.")
    try:
        updated = parsedate_to_datetime(parts[2].strip() + " +0000").timestamp()
    except (ValueError, TypeError, OverflowError) as error:
        raise OSError("Scanner signature date is unavailable.") from error
    if not 0 <= time.time() - updated <= 72 * 3600:
        raise OSError("Scanner signatures are stale.")


def wait_for_database():
    deadline = time.monotonic() + 30
    while True:
        try:
            ensure_fresh_database()
            return
        except OSError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(1)


def scan(path):
    with socket.create_connection(("127.0.0.1", CLAMD_PORT), timeout=55) as connection, path.open("rb") as source:
        connection.sendall(b"zINSTREAM\0")
        while chunk := source.read(131_072):
            connection.sendall(struct.pack("!I", len(chunk)))
            connection.sendall(chunk)
        connection.sendall(b"\0\0\0\0")
        result = clamd_reply(connection)
    if result == "stream: OK":
        return "clean"
    if result.startswith(("stream: Heuristics.Limits.", "stream: Heuristics.Encrypted.", "stream: Heuristics.OLE2.")):
        return "unsupported"
    if result.startswith("stream: ") and result.endswith(" FOUND"):
        return "malware"
    raise OSError("Scanner did not complete.")


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(10)

    def log_message(self, *_args):
        # Signed storage URLs, filenames and request data never enter logs.
        return

    def respond(self, status, data):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != "/health":
            self.respond(404, {"error": "Not found."})
            return
        try:
            ensure_fresh_database()
        except OSError:
            self.respond(503, {"status": "unavailable"})
            return
        self.respond(200, {"status": "ready"})

    def do_POST(self):
        if self.path != "/scan":
            self.respond(404, {"error": "Not found."})
            return
        provided = self.headers.get("Authorization", "").encode()
        if not hmac.compare_digest(provided, ("Bearer " + TOKEN).encode()):
            self.respond(401, {"error": "Unauthorized."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 1 <= length <= 8192:
                raise ValueError()
            body = json.loads(self.rfile.read(length))
            source, filename, size = body["source"], body["filename"], body["size"]
            if not isinstance(source, str) or not isinstance(filename, str) or type(size) is not int or not 1 <= size <= MAX_BYTES:
                raise ValueError()
            extension(filename)
        except Unsupported:
            self.respond(200, {"verdict": "unsupported"})
            return
        except (ValueError, KeyError, TypeError, OSError):
            self.respond(400, {"error": "Invalid scan request."})
            return

        if not SCAN_SLOTS.acquire(timeout=25):
            self.respond(503, {"error": "Scanner is busy."})
            return
        try:
            wait_for_database()
            with tempfile.TemporaryDirectory(prefix="filelink-") as directory:
                path = Path(directory) / "object"
                fetch_file(source, size, path)
                verdict = scan(path)
                if verdict == "clean" and not is_supported(path, filename):
                    verdict = "unsupported"
        except (OSError, ValueError, subprocess.SubprocessError):
            self.respond(503, {"error": "Scan could not complete."})
            return
        finally:
            SCAN_SLOTS.release()
        self.respond(200, {"verdict": verdict})


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8080"))), Handler).serve_forever()
