"""`phomemo ui`: a local web interface for uploading, previewing and printing.

Standard library only. The browser uploads each file as a raw request body,
asks for it to be rendered with the current settings, shows the rendered
pages as thumbnails, and sends the whole queue to the printer. Rendering,
job building and transport are the same code the CLI uses.

Listens on 127.0.0.1 only: anyone who can reach it can print.
"""
from __future__ import annotations

import hmac
import io
import json
import queue
import re
import shutil
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import webbrowser
from dataclasses import dataclass, field
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse, parse_qs

from PIL import Image

from .. import escpos, raster, render, spec, testpage, transport
from .. import job as jobmod

STATIC = Path(__file__).parent / "static"
MAX_UPLOAD = 200 * 1024 * 1024
THUMB_WIDTH = 240
USB_MM_PER_S = 15.0                      # print head speed
BLE_SETTINGS = "x-apple.systempreferences:com.apple.preference.security?Privacy_Bluetooth"
_STATIC_TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
                 ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml"}
_DITHERS = (None, "hybrid") + raster.DITHERS
_LOCAL_HOSTS = ("127.0.0.1", "localhost", "::1")
INBOX_SETTLE = 1.0                       # seconds a file must sit unchanged before it's taken
INBOX_DONE = "Loaded"                    # subfolder taken files are filed away in


def default_inbox() -> Path:
    """The folder other programs leave files in for the print screen to pick
    up. PHOMEMO_INBOX moves it."""
    return Path(os.environ.get("PHOMEMO_INBOX") or Path.home() / "Thermal Inbox")


@dataclass
class Upload:
    id: str
    name: str
    path: Path
    kind: str | None = None
    pages: list = field(default_factory=list)
    error: str | None = None
    version: int = 0
    lock: threading.Lock = field(default_factory=threading.Lock)

    def info(self) -> dict:
        return {"id": self.id, "name": self.name, "kind": self.kind,
                "size": self.path.stat().st_size, "error": self.error,
                "version": self.version,
                "pages": [{"h": p.height} for p in self.pages]}


@dataclass
class Job:
    state: str = "idle"          # idle | printing | waiting | done | error | cancelled
    page: int = 0                # pages fully sent
    total: int = 0
    error: str | None = None
    started: float | None = None
    files: list = field(default_factory=list)
    via: str = "usb"
    phase: str = "sending"       # sending | connecting (BLE: sent in one go at the end)
    kind: str = "print"          # print | check (Bluetooth link test, no paper)
    cancel: threading.Event = field(default_factory=threading.Event)
    # Sheet media over Bluetooth or USB: one job per sheet; "waiting" between them.
    per_sheet: bool = False
    sheets: list = field(default_factory=list, repr=False)   # all sheets, in order
    keys: list = field(default_factory=list, repr=False)     # (file id, page index) per sheet
    density: int = 5

    def info(self) -> dict:
        return {"state": self.state, "page": self.page, "total": self.total,
                "error": self.error, "started": self.started, "files": self.files,
                "via": self.via, "phase": self.phase, "kind": self.kind,
                "per_sheet": self.per_sheet,
                "remaining": self.total - self.page if self.sheets else 0,
                # per-sheet jobs: which (file id, page index) is next, and which are done,
                # so the preview can point at the right sheet after pages are skipped
                "next": list(self.keys[self.page]) if self.sheets and self.page < len(self.keys) else None,
                "printed": [list(k) for k in self.keys[:self.page]]}


class App:
    def __init__(self, dry_run: Path | None = None, device: str | None = None,
                 from_app: bool = False, token: str | None = None,
                 inbox: Path | None = None):
        self.from_app = from_app          # started by Thermal.app, not Terminal
        # A folder the page takes files from, so something that can't reach
        # this server (it only answers its own page) can still queue a print
        # by saving a file. None: no inbox (tests, unless they ask for one).
        self.inbox = inbox
        if inbox is not None:
            try:
                inbox.mkdir(parents=True, exist_ok=True)
            except OSError:
                self.inbox = None
        # Thermal.app's window: every request must carry this secret (a cookie
        # the window gets on its first load), so nothing else on the Mac can
        # use the server. None for `phomemo ui`, which a browser tab opens.
        self.token = token
        self.last_seen = time.monotonic() # any request: an open page polls every 2 s
        self.dir = Path(tempfile.mkdtemp(prefix="phomemo-ui-"))
        # Uploads live only in this process. A page left open across a restart
        # sees a new instance id and re-uploads its files (it still has them).
        self.instance = uuid.uuid4().hex[:12]
        self.uploads: dict[str, Upload] = {}
        self.job = Job()
        self.dry_run = dry_run
        self.device = device
        self.lock = threading.Lock()
        # Where print jobs run. serve() swaps in the main thread: CoreBluetooth
        # connects reliably from the process's main thread, and fails its first
        # attempt with CBError 15 ("Failed to encrypt the connection") from a
        # worker thread far more often. Tests keep the default worker thread.
        self.submit = lambda fn: threading.Thread(target=fn, daemon=True).start()

    # --- printer -----------------------------------------------------------

    def status(self) -> dict:
        usb = [self.device] if self.device else transport.discover()
        try:
            from ..ble import authorization, printer_state as ble_state
            auth = authorization()
        except Exception:
            ble_state, auth = {}, None
        return {"instance": self.instance, "from_app": self.from_app,
                "usb": usb, "dry_run": str(self.dry_run) if self.dry_run else None,
                "ble": {"auth": auth, "paper": ble_state.get("paper"), "paper_at": ble_state.get("paper_at"),
                        "waiting_since": ble_state.get("waiting_since")},
                "now": time.time(),
                "usb_mm_per_s": USB_MM_PER_S,
                "ble_mm_per_s": _ble_mm_per_s(),
                "inbox": self.inbox_files(),
                "job": self.job.info()}

    # --- inbox ---------------------------------------------------------------

    def inbox_files(self) -> list[str]:
        """Names of the files waiting in the inbox, oldest first. Only plain
        files directly in the folder, and only once they have stopped changing,
        so one still being written is left for the next look."""
        if self.inbox is None:
            return []
        try:
            entries = list(os.scandir(self.inbox))
        except OSError:
            return []
        now, found = time.time(), []
        for e in entries:
            try:
                if e.name.startswith(".") or not e.is_file(follow_symlinks=False):
                    continue
                st = e.stat(follow_symlinks=False)
            except OSError:
                continue
            if 0 < st.st_size <= MAX_UPLOAD and now - st.st_mtime >= INBOX_SETTLE:
                found.append((st.st_mtime, e.name))
        return [name for _, name in sorted(found)]

    def inbox_path(self, name: str) -> Path | None:
        """The waiting file of that name, or None. A name is only ever matched
        against the folder's own listing, never joined to a path as given, so
        it can't point anywhere else."""
        return self.inbox / name if name in self.inbox_files() else None

    def inbox_done(self, name: str) -> bool:
        """File a waiting file away in the inbox's Loaded folder, once the page
        has it, so it is taken once and nothing is deleted."""
        path = self.inbox_path(name)
        if path is None:
            return False
        done = self.inbox / INBOX_DONE
        done.mkdir(exist_ok=True)
        dest = done / name
        if dest.exists():
            p = Path(name)
            dest = done / f"{p.stem} {time.strftime('%Y-%m-%d %H%M%S')}{p.suffix}"
        os.replace(path, dest)
        return True

    def start_job(self, pages: list[Image.Image], density: int, copies: int,
                  media: str, via: str, files: list[str], keys: list | None = None) -> Job:
        """keys: (file id, page index) for each page, so a per-sheet job can
        drop pages the person skips while it waits between sheets."""
        with self.lock:
            if self.job.state == "printing":
                raise RuntimeError("a job is already printing")
            if self.dry_run is not None:
                via = "dry"           # written to a file: never Bluetooth, page progress works
            job = Job(state="printing", total=len(pages) * copies, started=time.time(),
                      files=files, via=via)
            if via in ("ble", "usb") and spec.page_height_dots(media) is not None:
                job.per_sheet, job.density = True, density
                job.sheets = jobmod.one_per_sheet(pages, copies)
                if keys is not None and len(keys) == len(pages):
                    job.keys = [k for _ in range(max(1, copies)) for k in keys]
            self.job = job
        if job.per_sheet:
            self.submit(lambda: self._run_sheet(job))
        else:
            self.submit(lambda: self._run(job, pages, density, copies, media, via))
        return job

    def next_sheet(self, keep: set | None = None) -> Job:
        """Print the next sheet of a per-sheet job: after the person loads it, or
        to try a sheet again after an error. keep: the (file id, page index)
        pages still wanted; sheets not yet printed that aren't in it are dropped."""
        with self.lock:
            job = self.job
            if job.state not in ("waiting", "error") or not job.sheets:
                raise RuntimeError("no sheets are waiting to print")
            if keep is not None and job.keys:
                left = [(s, k) for s, k in zip(job.sheets[job.page:], job.keys[job.page:])
                        if tuple(k) in keep]
                job.sheets = job.sheets[:job.page] + [s for s, _ in left]
                job.keys = job.keys[:job.page] + [k for _, k in left]
                job.total = len(job.sheets)
                if job.page >= job.total:
                    job.state, job.sheets = "done", []
                    return job
            job.state, job.error, job.phase = "printing", None, "sending"
        self.submit(lambda: self._run_sheet(job))
        return job

    def cancel(self) -> Job:
        with self.lock:
            job = self.job
            job.cancel.set()
            if job.state in ("waiting", "error") and job.sheets:
                job.state, job.sheets = "cancelled", []
        return job

    def check_ble(self) -> Job:
        """Connect over Bluetooth and send only ESC @ (reset): proves the link, uses no paper."""
        with self.lock:
            if self.job.state == "printing":
                raise RuntimeError("a job is already printing")
            job = Job(state="printing", started=time.time(), files=["Bluetooth check"],
                      via="ble", phase="connecting", kind="check")
            self.job = job
        self.submit(lambda: self._check(job))
        return job

    def _check(self, job: Job):
        try:
            with transport.open_port(ble="auto", ble_require_paper=False,
                                     ble_isolate=True) as port:
                port.send(escpos.initialize())
            job.state = "done"
        except Exception as e:
            job.state, job.error = "error", str(e).strip()

    def _run(self, job: Job, pages, density: int, copies: int, media: str, via: str):
        feed = 3 if spec.page_height_dots(media) is None else 0
        ble = "auto" if via == "ble" else None
        try:
            device = None
            if self.dry_run is None and ble is None:
                device = self.device or transport.autodetect()
            with transport.open_port(device=device, dry_run_path=self.dry_run,
                                     dry_run=self.dry_run is not None, ble=ble,
                                     ble_eject=spec.page_height_dots(media) is not None,
                                     ble_isolate=True) as port:
                port.send(escpos.initialize() + escpos.density(density))
                for page in jobmod.sequence(pages, copies, media):
                    if job.cancel.is_set():
                        job.state = "cancelled"
                        return
                    port.send(b"".join(escpos.raster_block(wb, h, data)
                                       for wb, h, data in raster.bands(page)))
                    if self.dry_run is not None:   # let the UI show progress
                        time.sleep(0.6)
                    if ble is None:   # BLE buffers everything and sends on close
                        job.page += 1
                port.send(escpos.feed(feed) + escpos.cut("none"))
                if ble is not None:
                    job.phase = "connecting"
            job.page, job.state = job.total, "done"
        except Exception as e:   # surfaced to the browser, not the console
            job.state, job.error = "error", str(e).strip()

    def _run_sheet(self, job: Job):
        """One sheet, then wait for the next to be loaded. The M08F takes in a
        whole job even after the sheet has run out, so sending every sheet at
        once printed the first and dropped the rest unseen."""
        page = job.sheets[job.page]
        try:
            if job.via == "usb":
                port_cm = transport.open_port(device=self.device or transport.autodetect())
            else:
                port_cm = transport.open_port(ble="auto", ble_eject=True, ble_isolate=True)
            with port_cm as port:
                port.send(escpos.initialize() + escpos.density(job.density))
                port.send(b"".join(escpos.raster_block(wb, h, data)
                                   for wb, h, data in raster.bands(page)))
                port.send(escpos.feed(0) + escpos.cut("none"))
                job.phase = "connecting"
        except Exception as e:   # the sheet stays next, so it can be tried again
            job.state, job.error = "error", str(e).strip()
            return
        with self.lock:
            job.page += 1
            if job.page >= job.total:
                job.state, job.sheets = "done", []
            elif job.cancel.is_set():
                job.state, job.sheets = "cancelled", []
            else:
                job.state, job.phase = "waiting", "sending"

    def idle_for(self) -> float:
        """Seconds since the last request, or 0 while a job is printing."""
        if self.job.state == "printing":
            return 0.0
        return time.monotonic() - self.last_seen

    def ble_settings(self) -> None:
        """Open System Settings at Privacy & Security > Bluetooth."""
        subprocess.run(["open", BLE_SETTINGS], check=True)

    def ble_ask_again(self) -> Job:
        """Forget a "Don't Allow" so macOS asks again, then use Bluetooth to
        make it ask. Only for Thermal.app: resetting Terminal's permission
        would affect everything run from Terminal."""
        if not self.from_app:
            raise RuntimeError("only Thermal.app can ask again; use System Settings")
        from ..macapp import BUNDLE_ID, WEB_BUNDLE_ID
        bundle = BUNDLE_ID if self.token else WEB_BUNDLE_ID   # the window has a token
        done = subprocess.run(["tccutil", "reset", "BluetoothAlways", bundle],
                              capture_output=True, text=True)
        if done.returncode:
            raise RuntimeError("macOS wouldn't reset it: "
                               + (done.stderr.strip() or "tccutil failed")
                               + ". Turn on Thermal in System Settings instead.")
        return self.check_ble()

    # --- files ---------------------------------------------------------------

    def add(self, name: str, body: bytes) -> Upload:
        uid = uuid.uuid4().hex[:12]
        suffix = Path(name).suffix.lower()
        if not re.fullmatch(r"\.[a-z0-9]{1,8}", suffix):
            suffix = ""
        path = self.dir / f"{uid}{suffix}"
        path.write_bytes(body)
        up = Upload(uid, Path(name).name or "untitled", path)
        self.uploads[uid] = up
        return up

    def render(self, up: Upload, opts: dict) -> Upload:
        ro = render.RenderOptions(
            media=opts.get("media") if opts.get("media") in spec.PAGE_SIZES_MM else "a4",
            dither=opts.get("dither") if opts.get("dither") in _DITHERS else None,
            fit=opts.get("fit") if opts.get("fit") in ("page", "width") else "page",
            monospace=bool(opts.get("mono")))
        with up.lock:
            try:
                up.kind = up.kind or render.detect_kind(str(up.path))
                up.pages, up.error = render.render(str(up.path), ro, kind=up.kind), None
            except Exception as e:
                up.pages, up.error = [], _render_error(e, up)
            up.version += 1
        return up

    def page_png(self, up: Upload, index: int, full: bool) -> bytes:
        page = up.pages[index]
        if not full:
            h = round(page.height * THUMB_WIDTH / page.width)
            page = page.convert("L").resize((THUMB_WIDTH, h), Image.Resampling.BOX)
        buf = io.BytesIO()
        page.save(buf, "PNG", optimize=not full)
        return buf.getvalue()


def _ble_mm_per_s() -> float:
    try:
        from ..ble import DEFAULT_RATE
    except Exception:
        DEFAULT_RATE = 20_000
    return round(DEFAULT_RATE / (spec.BYTES_PER_LINE * spec.DOTS_PER_MM), 2)


def _render_error(e: Exception, up: Upload) -> str:
    """A message about the person's file, not our temp copy of it."""
    text = _first_line(e).replace(str(up.path), up.name).replace(up.path.name, up.name)
    if up.kind == "pdf" and re.search(r"failed to open|cannot open|no objects|format error", text, re.I):
        return "Couldn't open this PDF. It may be damaged or not really a PDF."
    return text


def _first_line(e: Exception) -> str:
    text = str(e).strip() or type(e).__name__
    return text.splitlines()[0][:200]


class Handler(BaseHTTPRequestHandler):
    app: App
    server_version = "phomemo-ui"

    def parse_request(self) -> bool:
        self.app.last_seen = time.monotonic()
        return super().parse_request()

    def log_message(self, fmt, *args):   # quiet unless something fails
        if args and str(args[1])[:1] in "45":
            super().log_message(fmt, *args)

    # --- helpers -------------------------------------------------------------

    def _send(self, status: int, body: bytes, ctype: str, cache: bool = False):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "max-age=31536000, immutable" if cache else "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, status: int = 200):
        self._send(status, json.dumps(obj).encode(), "application/json")

    def _error(self, status: int, message: str):
        self._json({"error": message}, status)

    def _body(self) -> bytes:
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_UPLOAD:
            raise ValueError("file is larger than 200 MB")
        return self.rfile.read(n)

    def _upload(self, uid: str) -> Upload | None:
        up = self.app.uploads.get(uid)
        if up is None:
            self._error(404, "no such file")
        return up

    def _local_host(self) -> bool:
        """Only answer requests addressed to this machine by a local name. A site
        that points its own domain at 127.0.0.1 (DNS rebinding) is otherwise
        "same origin" with this server and could print or read uploads."""
        try:
            url = urlparse("//" + self.headers.get("Host", ""))
            port = url.port
        except ValueError:
            return False
        return url.hostname in _LOCAL_HOSTS and port in (None, self.server.server_address[1])

    def _authorized(self) -> bool:
        """With a token, the request must carry it as the `thermal` cookie."""
        if self.app.token is None:
            return True
        jar = SimpleCookie()
        try:
            jar.load(self.headers.get("Cookie", ""))
        except Exception:
            return False
        sent = jar["thermal"].value if "thermal" in jar else ""
        return hmac.compare_digest(sent.encode(), self.app.token.encode())

    def _sign_in(self, url) -> bool:
        """The window's first load is /?key=TOKEN: swap the key for a cookie and
        reload without it, so the secret never sits in the page's address."""
        key = parse_qs(url.query).get("key", [""])[0]
        if self.app.token is None or not hmac.compare_digest(key.encode(), self.app.token.encode()):
            return False
        self.send_response(303)
        self.send_header("Location", "/")
        self.send_header("Set-Cookie", f"thermal={self.app.token}; Path=/; HttpOnly; SameSite=Strict")
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        return True

    def _same_origin(self) -> bool:
        """Refuse writes from other sites the browser happens to have open."""
        origin = self.headers.get("Origin")
        host = self.headers.get("Host", "")
        return origin is None or urlparse(origin).netloc == host

    # --- routes --------------------------------------------------------------

    def do_GET(self):
        if not self._local_host():
            return self._error(403, "unknown host")
        url = urlparse(self.path)
        if url.path == "/" and self._sign_in(url):
            return
        if not self._authorized():
            return self._error(403, "open this from Thermal")
        parts = [p for p in url.path.split("/") if p]
        if url.path == "/":
            return self._static("index.html")
        if parts[:1] == ["static"] and len(parts) == 2:
            return self._static(parts[1])
        if url.path == "/api/status":
            return self._json(self.app.status())
        if url.path == "/api/job":
            return self._json(self.app.job.info())
        if parts[:2] == ["api", "files"] and len(parts) == 5 and parts[3] == "pages":
            up = self._upload(parts[2])
            if up is None:
                return
            try:
                i = int(parts[4])
                png = self.app.page_png(up, i, parse_qs(url.query).get("size") == ["full"])
            except (ValueError, IndexError):
                return self._error(404, "no such page")
            return self._send(200, png, "image/png", cache=True)
        if parts[:2] == ["api", "inbox"] and len(parts) == 3:
            path = self.app.inbox_path(unquote(parts[2]))
            if path is None:
                return self._error(404, "no such file")
            return self._send(200, path.read_bytes(), "application/octet-stream")
        self._error(404, "not found")

    def do_POST(self):
        if not (self._local_host() and self._same_origin() and self._authorized()):
            return self._error(403, "cross-origin request refused")
        parts = [p for p in urlparse(self.path).path.split("/") if p]
        try:
            if parts == ["api", "files"]:
                name = unquote(self.headers.get("X-Filename") or "untitled")
                up = self.app.add(name, self._body())
                return self._json(up.info(), 201)
            if parts[:2] == ["api", "files"] and len(parts) == 4 and parts[3] == "render":
                up = self._upload(parts[2])
                if up is None:
                    return
                return self._json(self.app.render(up, _object(self._body())).info())
            if parts == ["api", "print"]:
                return self._print(_object(self._body()))
            if parts == ["api", "test"]:
                req = _object(self._body())
                density = _clamp(req.get("density"), 1, 8, 5)
                job = self.app.start_job([testpage.build(density)], density, 1, "a4",
                                         req.get("via", "usb"), ["Calibration page"])
                return self._json(job.info(), 202)
            if parts == ["api", "ble", "check"]:
                return self._json(self.app.check_ble().info(), 202)
            if parts == ["api", "ble", "settings"]:
                self.app.ble_settings()
                return self._json({"ok": True})
            if parts == ["api", "ble", "ask-again"]:
                return self._json(self.app.ble_ask_again().info(), 202)
            if parts == ["api", "job", "cancel"]:
                return self._json(self.app.cancel().info())
            if parts == ["api", "job", "next"]:
                req = _object(self._body())
                keep = None
                if "files" in req:
                    keep = {k for _, _, ks in _selection(self.app, req) for k in ks}
                return self._json(self.app.next_sheet(keep).info(), 202)
        except RuntimeError as e:
            return self._error(409, str(e))
        except ValueError as e:
            return self._error(400, str(e))
        self._error(404, "not found")

    def do_DELETE(self):
        if not (self._local_host() and self._same_origin() and self._authorized()):
            return self._error(403, "cross-origin request refused")
        parts = [p for p in urlparse(self.path).path.split("/") if p]
        if parts[:2] == ["api", "files"] and len(parts) == 3:
            up = self.app.uploads.pop(parts[2], None)
            if up:
                up.path.unlink(missing_ok=True)
            return self._json({"ok": True})
        if parts[:2] == ["api", "inbox"] and len(parts) == 3:
            if self.app.inbox_done(unquote(parts[2])):
                return self._json({"ok": True})
            return self._error(404, "no such file")
        self._error(404, "not found")

    def _print(self, req: dict):
        media = req.get("media") if req.get("media") in spec.PAGE_SIZES_MM else "a4"
        pages, names, keys = [], [], []
        for up, chosen, ks in _selection(self.app, req):
            pages.extend(chosen)
            names.append(up.name)
            keys.extend(ks)
        if not pages:
            raise ValueError("nothing to print")
        job = self.app.start_job(pages, _clamp(req.get("density"), 1, 8, 5),
                                 _clamp(req.get("copies"), 1, 99, 1), media,
                                 req.get("via", "usb"), names, keys)
        self._json(job.info(), 202)

    def _static(self, name: str):
        path = STATIC / name
        if path.suffix not in _STATIC_TYPES or not path.is_file():
            return self._error(404, "not found")
        self._send(200, path.read_bytes(), _STATIC_TYPES[path.suffix])


def _selection(app: App, req: dict):
    """(upload, pages, [(file id, page index)]) for each file in a print request.
    Entries are an id, or {id, pages: [index, ...]} to print only some pages."""
    files = req.get("files")
    for entry in files if isinstance(files, list) else []:
        uid, which = (entry.get("id"), entry.get("pages")) if isinstance(entry, dict) else (entry, None)
        if not isinstance(uid, str) or not (which is None or isinstance(which, list)):
            continue
        up = app.uploads.get(uid)
        if not (up and up.pages):
            continue
        idx = range(len(up.pages)) if which is None else \
            [i for i in which if isinstance(i, int) and 0 <= i < len(up.pages)]
        if idx:
            yield up, [up.pages[i] for i in idx], [(uid, i) for i in idx]


def _object(body: bytes) -> dict:
    """A JSON request body that must be an object; anything else is a 400."""
    obj = json.loads(body or b"{}")
    if not isinstance(obj, dict):
        raise ValueError("expected a JSON object")
    return obj


def _clamp(v, lo: int, hi: int, default: int) -> int:
    try:
        return max(lo, min(hi, int(v)))
    except (TypeError, ValueError):
        return default


def serve(port: int = 8632, open_browser: bool = True, dry_run: Path | None = None,
          device: str | None = None, idle_exit: float | None = None,
          from_app: bool = False) -> int:
    """Run until Ctrl-C or SIGTERM (Thermal.app's Quit), or, with idle_exit,
    until no page has been open for that many seconds. Hidden tabs still poll
    at least once a minute, so idle_exit should be well above 60."""
    app = App(dry_run=dry_run, device=device, from_app=from_app, inbox=default_inbox())
    if from_app:   # Bluetooth job processes word their permission fix for Thermal
        os.environ["PHOMEMO_FROM_APP"] = "1"
    handler = type("BoundHandler", (Handler,), {"app": app})
    try:
        httpd = ThreadingHTTPServer(("127.0.0.1", port), handler)
    except OSError as e:
        if e.errno != 48:   # EADDRINUSE on macOS
            raise
        print(f"Port {port} is in use: is `phomemo ui` already running in another window?\n"
              f"Stop it with Ctrl-C there, or pick another port: phomemo ui --port {port + 1}",
              file=sys.stderr)
        return 1
    jobs: queue.Queue = queue.Queue()
    app.submit = jobs.put                 # jobs run on this (the main) thread
    url = f"http://127.0.0.1:{port}/"
    print(f"Phomemo UI at {url}" + (f"  (dry run -> {dry_run})" if dry_run else ""),
          file=sys.stderr)
    print("Ctrl-C to stop." + (f" Stops by itself {idle_exit:g} s after the page closes."
                               if idle_exit else ""), file=sys.stderr)
    if open_browser:
        threading.Timer(0.3, webbrowser.open, args=(url,)).start()
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    def on_term(signum, frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, on_term)
    try:
        while not (idle_exit and app.idle_for() > idle_exit):
            try:
                fn = jobs.get(timeout=0.5)   # short timeout keeps Ctrl-C responsive
            except queue.Empty:
                continue
            fn()
        print("No page open; stopping.", file=sys.stderr)
    except KeyboardInterrupt:
        pass
    finally:
        httpd.shutdown()
        httpd.server_close()
        shutil.rmtree(app.dir, ignore_errors=True)
    return 0
