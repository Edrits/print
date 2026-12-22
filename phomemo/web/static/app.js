/* Thermal: the print screen. Plain JS, no build step. */
(() => {
  "use strict";

  const DOTS_PER_MM = 8;
  const WIDTH_DOTS = 1664;
  const DITHERS = [["Auto", null], ["Sharp", "threshold"], ["Photo", "atkinson"], ["Ordered", "ordered"]];
  const MEDIA = [["a4", "A4 · 210 × 297 mm"], ["letter", "US Letter · 216 × 279 mm"], ["continuous", "Continuous (fanfold)"]];
  const RENDER_KEYS = ["media", "dither", "fit", "mono"];
  const MAX_UPLOAD = 200 * 1024 * 1024;   // the server's limit

  const ICON = {
    up: '<path d="M8 10.5V2M4.5 5.5L8 2l3.5 3.5M2.5 10.5v3h11v-3"/>',
    printer: '<path d="M4.5 6V1.5h7V6M4.5 12H2.5V6.5h11V12h-2M4.5 10h7v4.5h-7z"/>',
    printerOff: '<path d="M4.5 6V1.5h7V6M4.5 12H2.5V6.5h11V12h-2M4.5 10h7v4.5h-7zM1.5 1.5l13 13"/>',
    usb: '<path d="M8 1.5v10M5.5 4L8 1.5 10.5 4M8 11.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3M4 6v2.5l4 2M12 5.5v2.5l-4 2"/>',
    ble: '<path d="M4.5 4.5l7 7L8 15V1l3.5 3.5-7 7"/>',
    file: '<path d="M9.5 1.5h-6v13h9v-10zM9.5 1.5v3h3"/>',
    x: '<path d="M4 4l8 8M12 4l-8 8"/>',
    grip: '<path d="M6 4h.01M10 4h.01M6 8h.01M10 8h.01M6 12h.01M10 12h.01" stroke-width="2.4"/>',
    undo: '<path d="M3 6.5h7a3.5 3.5 0 0 1 0 7H6M6 3.5l-3 3 3 3"/>',
    left: '<path d="M10 3L5 8l5 5"/>', right: '<path d="M6 3l5 5-5 5"/>',
  };
  const icon = (name) => `<svg class="tp-icon" viewBox="0 0 16 16" aria-hidden="true">${ICON[name]}</svg>`;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const $ = (id) => document.getElementById(id);

  // ---- state ---------------------------------------------------------------

  const defaults = { media: "a4", density: 5, dither: null, copies: 1, fit: "page", mono: false, via: "ble" };     // Bluetooth first; USB is the fallback
  const settings = Object.assign({}, defaults, load("thermal.settings"));
  const state = {
    files: [],            // {id, name, kind, size, status: uploading|rendering|ready|error, error, pages:[{h}], skip:[page index], version}
    selected: null,
    status: null,         // /api/status
    statusError: false,
    dismissedJob: load("thermal.dismissed"),
    lightbox: null,       // {fileIndex, pageIndex}
    removed: new Set(),   // ids of files taken out of the queue, so a running job drops them too
    notice: null,         // a request that failed to start, shown above the work
  };

  function load(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }
  function save(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* private window */ } }

  // ---- server --------------------------------------------------------------

  async function api(path, opts = {}) {
    const res = await fetch(path, opts);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
    return body;
  }
  const postJSON = (path, data) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });

  // Renders run one at a time: PDF and Markdown rendering are CPU-heavy, and the
  // queue keeps results arriving in the order the person sees them.
  let renderChain = Promise.resolve();
  function queueRender(f) {
    f.status = "rendering";
    const opts = { media: settings.media, dither: settings.dither, fit: settings.fit, mono: settings.mono };
    renderChain = renderChain.then(async () => {
      if (!state.files.includes(f)) return;
      try {
        const info = await postJSON(`/api/files/${f.id}/render`, opts);
        if (info.pages.length !== f.pages.length) f.skip = [];   // different pages now: skips no longer point at the same ones
        Object.assign(f, { kind: info.kind, pages: info.pages, version: info.version, error: info.error });
        f.status = info.error ? "error" : "ready";
      } catch (e) { f.status = "error"; f.error = e.message; }
      draw();
    });
  }

  async function addFiles(list) {
    const files = [...list].filter((f) => f.size > 0);
    const empty = [...list].filter((f) => !f.size).map((f) => f.name);
    if (empty.length) { state.notice = `Nothing to print in ${empty.join(", ")}: ${empty.length === 1 ? "the file is" : "the files are"} empty.`; draw(); }
    for (const file of files) {
      const f = { id: null, file, name: file.name || "untitled", size: file.size, status: "uploading", pages: [], skip: [], version: 0 };
      state.files.push(f);
      await upload(f);
    }
  }

  async function upload(f) {
    f.id = null;
    f.status = "uploading";
    draw();
    try {
      if (f.size > MAX_UPLOAD) throw new Error("Larger than 200 MB, the most this can take.");
      const info = await api("/api/files", { method: "POST", headers: { "X-Filename": encodeURIComponent(f.name) }, body: f.file });
      f.id = info.id;
      queueRender(f);
    } catch (e) { f.status = "error"; f.error = e.message; }
    draw();
  }

  // The server keeps uploads in memory only. If it restarted while this page
  // stayed open, its file ids are gone: send the files again, in queue order.
  let instance = null;
  async function checkInstance(id) {
    const restarted = instance && id !== instance;
    instance = id;              // before re-uploading, so the next poll doesn't start again
    if (!restarted) return;
    for (const f of [...state.files]) {
      if (state.files.includes(f)) await upload(f);
    }
  }

  async function removeFile(f) {
    state.files = state.files.filter((x) => x !== f);
    if (state.selected === f.id) state.selected = null;
    if (f.id) state.removed.add(f.id);
    draw();
    if (f.id) api(`/api/files/${f.id}`, { method: "DELETE" }).catch(() => {});
  }

  let polling = null;
  async function poll() {
    clearTimeout(polling);
    try {
      state.status = await api("/api/status");
      state.statusError = false;
      checkInstance(state.status.instance);
    } catch { state.statusError = true; }
    draw();
    const printing = state.status && state.status.job.state === "printing";
    polling = setTimeout(poll, printing ? 500 : 2000);
  }

  async function startPrint() {
    const ids = readyFiles().map((f) => ({ id: f.id, pages: kept(f) }));
    try {
      await postJSON("/api/print", { files: ids, density: settings.density, copies: settings.copies, media: settings.media, via: settings.via });
      state.notice = null;
      scrollToTop();
    } catch (e) { state.notice = `Couldn't start printing: ${e.message}`; }
    poll();
  }
  async function testPage() {
    try { await postJSON("/api/test", { density: settings.density, via: settings.via }); state.notice = null; scrollToTop(); }
    catch (e) { state.notice = `Couldn't print the test page: ${e.message}`; }
    poll();
  }
  async function checkBle() {
    try { await postJSON("/api/ble/check", {}); state.notice = null; scrollToTop(); }
    catch (e) { state.notice = `Couldn't start the check: ${e.message}`; }
    poll();
  }
  async function askBleAgain() {
    try { await postJSON("/api/ble/ask-again", {}); state.notice = null; scrollToTop(); }
    catch (e) { state.notice = `Couldn't ask again: ${e.message}`; }
    poll();
  }
  // The progress panel sits at the top of the main column: bring it into view.
  function scrollToTop() { $("main").scrollTo({ top: 0 }); window.scrollTo({ top: 0 }); }
  async function cancelJob() { await postJSON("/api/job/cancel", {}).catch(() => {}); poll(); }
  async function nextSheet() {
    // Send what's still wanted. Start from what the job has left and drop only
    // pages skipped or removed here: a file this page doesn't know (it was
    // reloaded) or is still rendering must not count as unwanted.
    const files = wantedLeft().map(([id, i]) => ({ id, pages: [i] }));
    try { await postJSON("/api/job/next", { files, density: settings.density, via: settings.via }); state.notice = null; scrollToTop(); }
    catch (e) { state.notice = `Couldn't print the next sheet: ${e.message}`; }
    poll();
  }

  // ---- derived -------------------------------------------------------------

  // Pages the person skipped in the preview stay rendered and visible, but don't print.
  const skipped = (f, i) => f.skip.includes(i);
  const kept = (f) => f.pages.map((_, i) => i).filter((i) => !skipped(f, i));
  const shownFiles = () => state.files.filter((f) => f.status === "ready" && f.pages.length);
  const readyFiles = () => shownFiles().filter((f) => kept(f).length);
  const job = () => (state.status ? state.status.job : { state: "idle" });
  const printing = () => job().state === "printing";
  // A per-sheet Bluetooth job with sheets left: waiting for the next, or stopped on an error.
  const resumable = () => ["waiting", "error"].includes(job().state) && job().remaining > 0;
  const wantedLeft = () => (job().left || []).filter(([id, i]) => {
    const f = state.files.find((x) => x.id === id);
    return f ? !skipped(f, i) : !state.removed.has(id);
  });
  // Every remaining page was skipped or removed: the next step ends the job and prints nothing.
  const nothingLeft = () => resumable() && (job().left || []).length > 0 && !wantedLeft().length;
  // What a job prints was fixed when it started, so the settings that shape pages wait for it to end.
  const locked = () => resumable() || !!job().held || (printing() && job().kind !== "check");
  const sheetMM = (p) => p.h / DOTS_PER_MM;

  function totals() {
    const files = readyFiles();
    const pages = files.flatMap((f) => kept(f).map((i) => f.pages[i]));
    const mm = pages.reduce((s, p) => s + sheetMM(p), 0) * settings.copies;
    const speed = settings.via === "ble" ? (state.status?.ble_mm_per_s || 12) : (state.status?.usb_mm_per_s || 15);
    return { files: files.length, sheets: pages.length * settings.copies, perCopy: pages.length, mm, seconds: mm / speed,
      noun: settings.media === "continuous" ? "page" : "sheet" };
  }

  function connection() {
    const s = state.status;
    if (state.statusError || !s) return { kind: s ? "lost" : "search" };
    if (s.dry_run) return { kind: "dry", detail: s.dry_run };
    if (settings.via === "ble") return { kind: ["denied", "restricted"].includes(s.ble?.auth) ? "ble-blocked" : "ble" };
    if (s.usb.length) return { kind: "usb", detail: s.usb[0] };
    return { kind: "off" };
  }
  const canSend = () => ["dry", "ble", "usb"].includes(connection().kind);

  const fmtTime = (s) => {
    s = Math.max(0, Math.round(s));
    if (s >= 3600) return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };
  const fmtSize = (b) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : b >= 1e3 ? `${Math.round(b / 1e3)} KB` : `${b} B`);
  const kindTag = (f) => (f.name.split(".").pop() || f.kind || "?").slice(0, 4).toLowerCase();
  const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
  const thumb = (f, i, full) => `/api/files/${f.id}/pages/${i}?v=${f.version}${full ? "&size=full" : ""}`;

  // ---- views ---------------------------------------------------------------

  function viewPill() {
    const j = job();
    if (j.state === "printing" && j.kind === "check") return `<span class="tp-status tp-status--busy"><span class="tp-dot"></span>Checking Bluetooth…</span>`;
    if (j.state === "printing" && j.per_sheet) return `<span class="tp-status tp-status--busy"><span class="tp-dot"></span>Printing <span class="tp-via">sheet ${j.page + 1}/${j.total}</span></span>`;
    if (j.state === "waiting") return `<span class="tp-status tp-status--warn"><span class="tp-dot"></span>Load sheet ${j.page + 1} <span class="tp-via">${j.page}/${j.total} printed</span></span>`;
    if (j.state === "printing" && j.via === "ble") return `<span class="tp-status tp-status--busy"><span class="tp-dot"></span>Sending <span class="tp-via">Bluetooth</span></span>`;
    if (j.state === "printing") return `<span class="tp-status tp-status--busy"><span class="tp-dot"></span>${j.via === "dry" ? "Writing" : "Printing"} <span class="tp-via">${Math.min(j.page + 1, j.total)}/${j.total}</span></span>`;
    if (resumable()) return `<span class="tp-status tp-status--off"><span class="tp-dot"></span>${j.check_failed ? "Printer check failed" : `Sheet ${j.page + 1} didn't print`} <span class="tp-via">${j.page}/${j.total} printed</span></span>`;
    const c = connection();
    switch (c.kind) {
      case "usb": return `<span class="tp-status"><span class="tp-dot"></span>Connected <span class="tp-via">USB</span></span>`;
      case "ble": {
        const seen = lastContact();
        if (seen && !seen.ok) return `<span class="tp-status tp-status--off"><span class="tp-dot"></span>${seen.btOff ? "Bluetooth is off" : "Printer not found"} <span class="tp-via">Bluetooth</span></span>`;
        if (!seen) return `<span class="tp-status tp-status--idle"><span class="tp-dot"></span>Not checked yet <span class="tp-via">Bluetooth</span></span>`;
        const paper = state.status?.ble?.paper;
        if (paper === false) return `<span class="tp-status tp-status--off"><span class="tp-dot"></span>No paper <span class="tp-via">Bluetooth</span></span>`;
        return `<span class="tp-status"><span class="tp-dot"></span>${paper ? "Paper loaded" : "Printer found"} <span class="tp-via">${seen.when}</span></span>`;
      }
      case "ble-blocked": return `<span class="tp-status tp-status--off"><span class="tp-dot"></span>Bluetooth blocked <span class="tp-via">macOS</span></span>`;
      case "dry": return `<span class="tp-status tp-status--warn"><span class="tp-dot"></span>Dry run <span class="tp-via">no printer</span></span>`;
      case "search": return `<span class="tp-status tp-status--busy"><span class="tp-dot"></span>Looking for printer…</span>`;
      case "lost": return `<span class="tp-status tp-status--off"><span class="tp-dot"></span>App server stopped</span>`;
      default: return `<span class="tp-status tp-status--off"><span class="tp-dot"></span>Not connected</span>`;
    }
  }

  function viewConn() {
    const c = connection();
    const card = (cls, glyph, title, detail, action = "") =>
      `<div class="tp-conn ${cls}" role="status"><div class="tp-conn-glyph">${icon(glyph)}</div><div><div class="tp-conn-state"><span class="tp-dot"></span>${title}</div><div class="tp-conn-detail">${detail}</div></div>${action}</div>`;
    const test = `<button class="tp-btn" data-action="test" title="Print the calibration page: ruler, border, dithering and type samples" ${printing() || resumable() ? "disabled" : ""}>Test page</button>`;
    let html;
    switch (c.kind) {
      case "usb": html = card("", "usb", "Connected over USB", `Phomemo M08F · <span class="tp-mono">${esc(c.detail)}</span>`, test); break;
      case "dry": html = card("tp-conn--dry", "file", "Dry run", `Nothing prints. Jobs are saved to ${esc(c.detail.split("/").pop())}`, test); break;
      case "ble": {
        const seen = lastContact();
        const [cls, title, detail] = !seen
          ? ["tp-conn--idle", "Not checked yet", "Turn the printer on (light blinks blue) and load a sheet (light turns green). Then check it, or just print."]
          : seen.btOff
            ? ["tp-conn--off", "Bluetooth is off", "Turn Bluetooth on in Control Centre, then check again."]
          : !seen.ok
            ? ["tp-conn--off", "Printer not found", "Turn it on (light blinks blue), keep it nearby, then check again."]
            : ["", "Printer found", `Last reached ${seen.when}. It connects again when you print.${paperLine()}`];
        html = card(cls, "ble", title, detail, `<div class="tp-conn-actions"><button class="tp-btn" data-action="ble-check" ${printing() ? "disabled" : ""}>${seen && !seen.ok ? "Check again" : "Check printer"}</button>${test}</div>`); break;
      }
      case "search": html = card("tp-conn--search", "printer", "Starting…", "Connecting to the app server"); break;
      case "ble-blocked": {
        const app = state.status.from_app ? "Thermal" : "Terminal";
        const askAgain = state.status.from_app && state.status.ble.auth === "denied"
          ? `<button class="tp-btn" data-action="ble-ask-again" ${printing() ? "disabled" : ""}>Ask again</button>` : "";
        html = card("tp-conn--off", "ble", `Bluetooth is blocked for ${app}`,
          `${askAgain ? "Ask again and choose Allow, or turn" : "Turn"} ${app} on in System Settings › Privacy &amp; Security › Bluetooth.`,
          `<div class="tp-conn-actions">${askAgain}<button class="tp-btn" data-action="ble-settings">Open settings</button></div>`);
        break;
      }
      case "lost": html = card("tp-conn--off", "printerOff", "Lost the app server", state.status.from_app
        ? "Thermal has quit. Open it again from the Dock or Applications."
        : "Run <code>phomemo ui</code> again in Terminal, then reload."); break;
      default: html = card("tp-conn--off", "printerOff", "No USB printer", "Plug in the cable, then hold the power button ~3 s until the light is solid red.", `<button class="tp-btn" data-action="retry">Check again</button>`);
    }
    const other = c.kind === "dry" || c.kind === "lost" || c.kind === "search" ? "" : settings.via === "ble"
      ? `<button class="tp-link tp-switch" data-action="via" data-value="usb">Use USB instead</button>`
      : `<button class="tp-link tp-switch" data-action="via" data-value="ble">Back to Bluetooth</button>`;
    return `<div class="tp-stack" style="gap:var(--space-3)"><div class="tp-overline">Printer</div>${html}${other}</div>`;
  }

  // Over Bluetooth the printer is only contacted during a check or a print, so
  // "reachable" is the outcome of the last of those, not a live connection.
  function lastContact() {
    const j = job();
    if (j.via !== "ble" || !j.started || j.state === "printing" || j.state === "idle") return null;
    // Only these errors come from a printer that answered; anything else (Bluetooth
    // off, nothing found, a crash) says nothing good about reaching it.
    const reached = !j.error || /No paper|out of paper|never took the sheet|printer disconnected|stopped accepting|dropped the Bluetooth connection after/i.test(j.error || "");
    const ago = Math.max(0, Math.round((state.status.now - j.seen) / 60));
    return { ok: reached, btOff: !reached && /turned off/i.test(j.error || ""), when: ago < 1 ? "just now" : `${ago} min ago` };
  }

  // Paper state is only known from what the printer last reported over Bluetooth.
  function paperLine() {
    const b = state.status?.ble;
    if (!b || b.paper === null || b.paper === undefined) return "";
    const ago = Math.max(0, Math.round((state.status.now - b.paper_at) / 60));
    const when = ago < 1 ? "just now" : `${ago} min ago`;
    return b.paper
      ? `<br><span class="tp-paper tp-paper--ok">● Paper loaded</span> <span class="tp-muted">(${when})</span>`
      : `<br><span class="tp-paper tp-paper--out">○ Out of paper</span> <span class="tp-muted">(${when})</span>`;
  }

  function viewSettings() {
    const off = locked() ? "disabled" : "";
    const media = MEDIA.map(([v, l]) => `<option value="${v}" ${settings.media === v ? "selected" : ""}>${l}</option>`).join("");
    const density = Array.from({ length: 8 }, (_, i) => i + 1).map((n) =>
      `<button data-action="density" data-value="${n}" class="${n < settings.density ? "tp-on" : ""}" aria-pressed="${n === settings.density}" aria-label="Density ${n}">${n}</button>`).join("");
    const dither = DITHERS.map(([l, v]) => `<button ${off} data-action="dither" data-value="${v ?? ""}" aria-pressed="${settings.dither === v}">${l}</button>`).join("");
    const mono = [["", "Standard"], ["1", "Monospace"]].map(([v, l]) => `<button ${off} data-action="mono" data-value="${v}" aria-pressed="${settings.mono === !!v}">${l}</button>`).join("");
    const fit = [["page", "Fit page"], ["width", "Fill width"]].map(([v, l]) => `<button ${off} data-action="fit" data-value="${v}" aria-pressed="${settings.fit === v}">${l}</button>`).join("");
    return `<div class="tp-stack">
      <div class="tp-overline">Settings</div>
      ${off && `<p class="tp-caption">This print is already laid out, so most settings unlock when it finishes${resumable() ? " or you press Stop. Density still applies from the next sheet" : ""}.</p>`}
      <label class="tp-field"><span class="tp-field-label">Paper</span><select class="tp-select" data-action="media" ${off}>${media}</select></label>
      <div class="tp-field"><div class="tp-field-label">Density <span class="tp-mono">${settings.density} / 8</span></div><div class="tp-density" role="group" aria-label="Density">${density}</div><div class="tp-scale"><span>Lighter</span><span>Darker</span></div></div>
      <div class="tp-field"><div class="tp-field-label">Dithering</div><div class="tp-seg" role="group" aria-label="Dithering">${dither}</div><p class="tp-caption">Auto picks per file: hybrid for PDFs, sharp for text, photo for images.</p></div>
      <div class="tp-field"><div class="tp-field-label">Photos</div><div class="tp-seg" role="group" aria-label="Photo fit">${fit}</div><p class="tp-caption">Fill width can span several sheets.</p></div>
      <div class="tp-field"><div class="tp-field-label">Text files</div><div class="tp-seg" role="group" aria-label="Text file font">${mono}</div><p class="tp-caption">Monospace keeps columns lined up in .txt and .log files.</p></div>
      <div class="tp-field"><div class="tp-field-label">Copies</div><div class="tp-stepper"><button ${settings.copies <= 1 ? "disabled" : off} data-action="copies" data-value="-1" aria-label="Fewer copies">−</button><span>${settings.copies}</span><button ${settings.copies >= 99 ? "disabled" : off} data-action="copies" data-value="1" aria-label="More copies">+</button></div></div>
    </div>`;
  }

  function viewProgress() {
    const j = job();
    if (j.state === "idle" || (j.state !== "printing" && state.dismissedJob === j.started)) return "";
    const what = j.files.length === 1 ? esc(j.files[0]) : plural(j.files.length, "file");
    const dismiss = `<button class="tp-btn tp-btn--ghost" data-action="dismiss">Dismiss</button>`;
    if (j.kind === "check") {
      if (j.state === "printing") return `<div class="tp-panel"><div class="tp-pad tp-stack" style="gap:var(--space-3)"><div class="tp-progress-row"><span class="tp-progress-title">Checking the printer…</span><span class="tp-caption">up to ~25 s</span></div><div class="tp-bar tp-bar--indeterminate"><span></span></div><p class="tp-caption">Connecting over Bluetooth and asking whether paper is loaded. The printer is slow to answer just after connecting. Nothing prints.</p></div></div>`;
      const body = j.state === "done"
        ? `<div class="tp-msg tp-msg--ok"><div><strong>Printer found.</strong><div class="tp-msg-detail">Connected and the printer answered. ${state.status?.ble?.paper === true ? "Paper is loaded." : state.status?.ble?.paper === false ? "No paper: load a sheet (the light turns green) before printing." : "It didn't say whether paper is loaded."} Nothing was printed.</div></div></div>`
        : `<div class="tp-msg tp-msg--error">${icon("x")}<div><strong>Couldn't reach the printer.</strong><div class="tp-msg-detail">${esc(j.error || "unknown error")}</div></div></div>`;
      return `<div class="tp-panel"><div class="tp-panel-head tp-panel-head--solo">${body}${dismiss}</div></div>`;
    }
    const ws = state.status?.ble?.waiting_since;
    const paused = ws && state.status.now - ws > 3 ? state.status.now - ws : 0;
    const bar = (done) => `<div class="tp-bar" style="--pages:${Math.min(j.total, 60)}"><span style="width:${(done / j.total) * 100}%"></span>${j.total <= 60 ? '<div class="tp-ticks"></div>' : ""}</div>`;
    if (j.state === "printing" && j.per_sheet && j.total > 1) {
      return `<div class="tp-panel tp-progress-panel">
        <div class="tp-panel-head"><div class="tp-row">${viewPill()}<span class="tp-caption">${what}</span></div></div>
        <div class="tp-pad"><div class="tp-progress">
          <div class="tp-progress-row"><span class="tp-figure" style="font-size:24px;line-height:28px">Sheet ${j.page + 1} <small>of ${j.total}</small></span><span class="tp-mono tp-muted" style="font-size:12px">${paused ? `paused ${fmtTime(paused)}` : j.via === "usb" ? "USB" : "Bluetooth"}</span></div>
          ${bar(j.page)}
          <p class="tp-caption">${paused
            ? (state.status.ble.paper === true
              ? "The printer has stopped taking data, usually to cool down after dark areas. It resumes on its own; this waits up to 3 minutes."
              : `The printer is waiting for sheet ${j.page + 1}. Feed it in straight until the printer grabs it (the light turns green); printing starts by itself. If you reset the printer, this stops within a few seconds.`)
            : `${j.via === "usb" ? "Sending this sheet." : "Connecting and sending this sheet."} Each sheet is its own job, so you'll be asked to load the next one.`}</p>
        </div></div></div>`;
    }
    if (j.state === "waiting") {
      return `<div class="tp-panel tp-progress-panel">
        <div class="tp-panel-head"><div class="tp-row">${viewPill()}<span class="tp-caption">${what}</span></div><button class="tp-btn" data-action="cancel">Stop</button></div>
        <div class="tp-pad"><div class="tp-progress">
          <div class="tp-progress-row"><span class="tp-figure" style="font-size:24px;line-height:28px">${j.page} <small>of ${j.total} printed</small></span><span class="tp-mono tp-muted" style="font-size:12px">${plural(j.remaining, "sheet")} left</span></div>
          ${bar(j.page)}
          <div class="tp-row" style="justify-content:space-between;gap:var(--space-4);flex-wrap:wrap">
            <p class="tp-caption" style="flex:1;min-width:200px">${j.page ? "Take out the printed sheet and feed" : "The printer answered. Feed"} in sheet ${j.page + 1} until the printer grabs it (the light turns green). Then print it.</p>
            <button class="tp-btn tp-btn--primary" data-action="next-sheet">${nothingLeft() ? "Finish" : `${icon("printer")} Print sheet ${j.page + 1}`}</button>
          </div>
        </div></div></div>`;
    }
    if (j.state === "printing" && j.via === "ble") {
      return `<div class="tp-panel tp-progress-panel">
        <div class="tp-panel-head"><div class="tp-row">${viewPill()}<span class="tp-caption">${what}</span></div></div>
        <div class="tp-pad"><div class="tp-progress">
          <div class="tp-progress-row"><span class="tp-progress-title">${paused ? "Printer paused" : "Sending over Bluetooth…"}</span><span class="tp-mono tp-muted" style="font-size:12px">${paused ? fmtTime(paused) : plural(j.total, "page")}</span></div>
          <div class="tp-bar tp-bar--indeterminate"><span></span></div>
          <p class="tp-caption">${paused
            ? (state.status.ble.paper === false ? "The printer reports it's out of paper. Load a sheet; printing continues when it's ready." : "The printer has stopped taking data, usually to cool down after dark areas. It resumes on its own; this waits up to 3 minutes.")
            : "Connecting to the printer, then sending the whole job. Page progress isn't available over Bluetooth."}</p>
        </div></div></div>`;
    }
    if (j.state === "printing") {
      const t = totals();
      const perSheet = t.sheets ? t.mm / t.sheets : 297;
      const left = ((j.total - j.page) * perSheet) / state.status.usb_mm_per_s;
      const pct = j.total ? (j.page / j.total) * 100 : 0;
      return `<div class="tp-panel tp-progress-panel">
        <div class="tp-panel-head"><div class="tp-row">${viewPill()}<span class="tp-caption">${what}</span></div>${j.per_sheet ? "" : '<button class="tp-btn" data-action="cancel">Cancel</button>'}</div>
        <div class="tp-pad"><div class="tp-progress">
          <div class="tp-progress-row"><span class="tp-figure" style="font-size:24px;line-height:28px">Page ${Math.min(j.page + 1, j.total)} <small>of ${j.total}</small></span><span class="tp-mono tp-muted" style="font-size:12px">~${fmtTime(left)} left</span></div>
          <div class="tp-bar" style="--pages:${Math.min(j.total, 60)}"><span style="width:${pct}%"></span>${j.total <= 60 ? '<div class="tp-ticks"></div>' : ""}</div>
        </div></div></div>`;
    }
    const msg = {
      done: j.via === "dry"
        ? `<div class="tp-msg tp-msg--ok">Wrote ${plural(j.total, "page")} from ${what} to ${esc((state.status.dry_run || "").split("/").pop())}. Nothing was printed.</div>`
        : `<div class="tp-msg tp-msg--ok">Printed ${plural(j.total, "page")} from ${what}.</div>`,
      cancelled: j.per_sheet
        ? `<div class="tp-msg">Stopped after ${j.page} of ${plural(j.total, "sheet")}.</div>`
        : `<div class="tp-msg">Cancelled after ${plural(j.page, "page")}. The printer finishes what it already received.</div>`,
      error: `<div class="tp-msg tp-msg--error">${icon("x")}<div><strong>${j.page ? `Printing stopped after ${plural(j.page, "page")}.` : "Nothing was printed."}</strong><div class="tp-msg-detail">${esc(j.error || "unknown error")}</div>${j.via === "ble" ? '<div class="tp-msg-detail">USB is more reliable: plug in the cable, hold power ~3 s until the light is solid red, and switch the Printer panel to USB.</div>' : ""}</div></div>`,
    }[j.state] || "";
    if (resumable()) {
      const n = j.page + 1;
      const err = `<div class="tp-msg tp-msg--error">${icon("x")}<div><strong>${j.check_failed ? "Couldn't reach the printer." : `Sheet ${n} of ${j.total} didn't print.`}</strong><div class="tp-msg-detail">${esc(j.error || "unknown error")}</div><div class="tp-msg-detail">${j.page ? `${j.page === 1 ? "Sheet 1 is" : `Sheets 1–${j.page} are`} done and won't be reprinted. ` : ""}Fix the problem, then ${j.check_failed ? `print sheet ${n}` : `try sheet ${n} again`}.</div></div></div>`;
      return `<div class="tp-panel"><div class="tp-panel-head tp-panel-head--solo">${err}<div class="tp-row"><button class="tp-btn tp-btn--ghost" data-action="cancel">Stop</button><button class="tp-btn tp-btn--primary" data-action="next-sheet">${nothingLeft() ? "Finish" : j.check_failed ? `Print sheet ${n}` : `Try sheet ${n} again`}</button></div></div></div>`;
    }
    return `<div class="tp-panel"><div class="tp-panel-head tp-panel-head--solo">${msg}${dismiss}</div></div>`;
  }

  function viewNotice() {
    if (!state.notice) return "";
    return `<div class="tp-panel"><div class="tp-panel-head tp-panel-head--solo"><div class="tp-msg tp-msg--error">${icon("x")}<div>${esc(state.notice)}</div></div><button class="tp-btn tp-btn--ghost" data-action="notice-dismiss">Dismiss</button></div></div>`;
  }

  function viewSummary() {
    const t = totals();
    const speedNote = settings.via === "ble" ? "over Bluetooth" : "over USB, ~15 mm/s";
    const sheetLen = { a4: "A4 · 297 mm each", letter: "Letter · 279 mm each", continuous: "Continuous, trimmed" }[settings.media];
    const long = t.seconds > 600;
    const from = settings.copies > 1 ? `${settings.copies} copies × ${t.perCopy}` : `from ${plural(t.files, "file")}`;
    return `<div class="tp-panel tp-summary">
      <div class="tp-stat"><span class="tp-overline">${t.noun}s</span><span class="tp-figure">${t.sheets}</span><span class="tp-stat-note">${from}</span></div>
      <div class="tp-stat"><span class="tp-overline">Paper</span><span class="tp-figure">${(t.mm / 1000).toFixed(2)}<small>m</small></span><span class="tp-stat-note">${sheetLen}</span></div>
      <div class="tp-stat"><span class="tp-overline">Time</span><span class="tp-figure">~${fmtTime(t.seconds)}</span><span class="tp-stat-note ${long ? "tp-stat-note--warn" : ""}">${long ? "Long job, " : ""}${speedNote}</span></div>
    </div>`;
  }

  function viewPayout() {
    const j = job();
    const order = readyFiles();
    const total = order.reduce((s, f) => s + kept(f).length, 0);
    const anySkipped = shownFiles().some((f) => f.skip.length);
    // Continuous paper over Bluetooth sends the whole job at once: no current page to point at.
    const live = j.state === "printing" && j.via !== "ble" && !j.per_sheet && j.kind !== "check" && settings.copies === 1 && j.total === total;
    // Per-sheet Bluetooth jobs name the next page and the printed ones directly.
    const sheetJob = j.per_sheet && (j.state === "printing" || resumable()) && j.next;
    const isNext = (f, pi) => sheetJob && j.next[0] === f.id && j.next[1] === pi;
    const isPrinted = (f, pi) => sheetJob && !isNext(f, pi) && (j.printed || []).some(([id, i]) => id === f.id && i === pi);
    let n = 0;
    const groups = state.files.filter((f) => f.status !== "error").map((f, gi) => {
      const fi = state.files.indexOf(f);
      let sheets;
      if (f.status !== "ready") {
        sheets = `<div class="tp-sheet-wrap"><div class="tp-sheet tp-sheet--pending" style="aspect-ratio:210/297"></div><div class="tp-sheet-cap"><span>${f.status === "uploading" ? "Adding…" : "Rendering…"}</span></div></div>`;
      } else {
        sheets = f.pages.map((p, pi) => {
          const ratio = `${WIDTH_DOTS} / ${p.h}`;
          const tall = p.h / WIDTH_DOTS > 2.2;
          const skip = `<button class="tp-sheet-skip" data-action="skip" data-file="${fi}" data-page="${pi}" ${printing() ? "disabled" : ""}`;
          if (skipped(f, pi)) {
            return `<div class="tp-sheet-wrap tp-sheet-wrap--skipped"><button class="tp-sheet tp-sheet--skipped ${tall ? "tp-sheet--long" : ""}" style="aspect-ratio:${tall ? "210/420" : ratio}" data-action="zoom" data-file="${fi}" data-page="${pi}" aria-label="Skipped: page ${pi + 1} of ${esc(f.name)}"><img src="${thumb(f, pi)}" alt="" loading="lazy" draggable="false"></button>${skip} aria-label="Print page ${pi + 1} of ${esc(f.name)} again" title="Print this page">${icon("undo")}</button><div class="tp-sheet-cap"><span>Skipped</span></div></div>`;
          }
          const idx = n++;
          const cls = [tall && "tp-sheet--long", ((live && idx < j.page) || isPrinted(f, pi)) && "tp-sheet--done",
            ((live && idx === j.page) || isNext(f, pi)) && "tp-sheet--active",
            state.selected === f.id && !live && !sheetJob && "tp-sheet--active"].filter(Boolean).join(" ");
          const cap = isNext(f, pi) ? (j.state === "printing" ? "Printing" : "Next") : isPrinted(f, pi) ? "Printed" : `${idx + 1} / ${total}`;
          return `<div class="tp-sheet-wrap">${live ? "" : `${skip} aria-label="Skip page ${pi + 1} of ${esc(f.name)}" title="Skip this page">${icon("x")}</button>`}<button class="tp-sheet ${cls}" style="aspect-ratio:${tall ? "210/420" : ratio}" data-action="zoom" data-file="${fi}" data-page="${pi}" aria-label="Page ${idx + 1} of ${total}, ${esc(f.name)}"><img src="${thumb(f, pi)}" alt="" loading="lazy" draggable="false"></button><div class="tp-sheet-cap"><span>${cap}</span></div></div>`;
        }).join("");
      }
      return `${gi ? '<div class="tp-split"></div>' : ""}<div class="tp-group"><div class="tp-file-label" title="${esc(f.name)}">${esc(f.name)}</div><div class="tp-roll">${sheets}</div></div>`;
    }).join("");
    return `<div class="tp-stack" style="gap:var(--space-3)">
      <div class="tp-row" style="justify-content:space-between"><span class="tp-overline">Preview</span><span class="tp-row" style="gap:var(--space-3)"><span class="tp-caption">Click a ${settings.media === "continuous" ? "page" : "sheet"} to see it full size · × skips it</span>${anySkipped ? `<button class="tp-link tp-switch" data-action="unskip-all" ${printing() ? "disabled" : ""}>Print all pages</button>` : ""}</span></div>
      <div class="tp-payout"><div class="tp-roll">${groups}</div></div>
    </div>`;
  }

  function viewQueue() {
    const rows = state.files.map((f, i) => {
      const st = {
        uploading: `<span class="tp-file-state tp-file-state--busy">Uploading…</span>`,
        rendering: `<span class="tp-file-state tp-file-state--busy">Rendering…</span>`,
        ready: `<span class="tp-file-state tp-file-state--ok">Ready</span>`,
        error: `<span class="tp-file-state tp-file-state--error">${icon("x")} Failed</span>`,
      }[f.status];
      const meta = f.status === "error" ? `<span class="tp-file-error">${esc(f.error || "Couldn't render this file")}</span>` : `${fmtSize(f.size)}${f.kind ? ` · ${f.kind}` : ""}`;
      const mini = f.status === "ready" && f.pages.length ? `<span class="tp-mini"><img src="${thumb(f, 0)}" alt="" draggable="false"></span>` : `<span class="tp-mini"></span>`;
      const pages = f.status !== "ready" ? "" : f.skip.length ? `${kept(f).length} of ${plural(f.pages.length, "page")}` : plural(f.pages.length, "page");
      return `<li class="tp-file tp-file--clickable ${f.id && state.selected === f.id ? "tp-file--selected" : ""}" draggable="${!printing()}" data-index="${i}" data-action="select">
        <span class="tp-grip" title="Drag to reorder">${icon("grip")}</span>${mini}
        <div style="min-width:0"><div class="tp-file-name" title="${esc(f.name)}">${esc(f.name)}</div><div class="tp-file-meta"><span class="tp-tag">${esc(kindTag(f))}</span>${meta}</div></div>
        ${st}<span class="tp-file-pages">${pages}</span>
        <button class="tp-btn tp-btn--icon tp-btn--ghost" data-action="remove" data-index="${i}" aria-label="Remove ${esc(f.name)}" ${printing() ? "disabled" : ""}>${icon("x")}</button></li>`;
    }).join("");
    return `<div class="tp-panel">
      <div class="tp-panel-head"><h2 class="tp-panel-title">Queue <span class="tp-muted tp-mono" style="font-weight:400">· ${plural(state.files.length, "file")}</span></h2><button class="tp-btn tp-btn--ghost" data-action="clear" ${printing() ? "disabled" : ""}>Clear</button></div>
      <ul class="tp-queue" id="queue">${rows}</ul></div>`;
  }

  const dropZone = (compact) => compact
    ? `<div class="tp-drop tp-drop--compact" data-action="pick" role="button" tabindex="0"><div class="tp-drop-icon">${icon("up")}</div><div><p class="tp-drop-title">Add more files</p><p class="tp-drop-hint">Drop anywhere, <span class="tp-link">browse</span>, or paste text with ⌘V</p></div></div>`
    : `<div class="tp-drop" data-action="pick" role="button" tabindex="0"><div class="tp-drop-icon">${icon("up")}</div><p class="tp-drop-title">Drop files to print</p><p class="tp-drop-hint">or <span class="tp-link">choose files</span> · paste text with ⌘V</p><div class="tp-drop-types"><span class="tp-tag">pdf</span><span class="tp-tag">md</span><span class="tp-tag">txt</span><span class="tp-tag">csv</span><span class="tp-tag">jpg</span><span class="tp-tag">png</span></div></div>`;

  function viewMain() {
    const progress = viewNotice() + viewProgress();
    if (!state.files.length) {
      return `${progress}<div class="tp-empty"><div><h1 class="tp-display">Ready to print</h1><p class="tp-caption" style="font-size:14px;line-height:20px;margin-top:var(--space-2)">Add PDFs, Markdown, text, CSV or photos. You'll see every sheet before anything prints.</p></div>${dropZone(false)}</div>`;
    }
    return `${progress}${shownFiles().length ? viewSummary() + viewPayout() : ""}${dropZone(true)}${viewQueue()}`;
  }

  function viewFoot() {
    const t = totals();
    const busy = state.files.some((f) => f.status === "uploading" || f.status === "rendering");
    const failed = state.files.filter((f) => f.status === "error").length;
    let reason = "", block = false;
    if (printing()) reason = { check: "Checking the printer…" }[job().kind] || (job().via === "dry" ? "Writing the job to a file…" : "Printing…");
    else if (!canSend()) { reason = connection().kind === "search" ? "Looking for the printer…" : "Printer not connected: see the Printer panel"; block = true; }
    else if (!state.files.length) reason = "Add a file to print";
    else if (busy) reason = "Waiting for files to finish rendering";
    else if (!t.sheets) { reason = "Nothing printable in the queue"; block = true; }
    else if (failed) reason = `${plural(failed, "file")} failed and will be skipped`;
    else reason = `${plural(t.sheets, t.noun)}, ${(t.mm / 1000).toFixed(2)} m of paper`;
    if (resumable()) {
      const j = job(), n = j.page + 1;
      if (nothingLeft()) return `<span class="tp-reason">The remaining pages were skipped or removed</span>
      <button class="tp-btn tp-btn--primary tp-btn--lg" data-action="next-sheet">Finish <span class="tp-kbd">⌘P</span></button>`;
      const why = j.check_failed ? `Printer check failed: sheet ${n} is still to print` : j.state === "waiting" && !j.page ? "Printer found: load sheet 1" : j.state === "waiting" ? `Sheet ${j.page} of ${j.total} printed: load sheet ${n}` : `Sheet ${n} didn't print`;
      return `<span class="tp-reason">${why}</span>
      <button class="tp-btn tp-btn--primary tp-btn--lg" data-action="next-sheet">${icon("printer")} Print sheet ${n} of ${j.total} <span class="tp-kbd">⌘P</span></button>`;
    }
    const disabled = printing() || !canSend() || busy || !t.sheets;
    const label = t.sheets ? `Print ${plural(t.sheets, t.noun)}` : "Print";
    return `<span class="tp-reason ${block ? "tp-reason--block" : ""}">${reason}</span>
      <button class="tp-btn tp-btn--primary tp-btn--lg" data-action="print" ${disabled ? "disabled" : ""}>${icon("printer")} ${label} <span class="tp-kbd">⌘P</span></button>`;
  }

  function viewLightbox() {
    const lb = state.lightbox;
    if (!lb) return "";
    const f = state.files[lb.fileIndex];
    if (!f || !f.pages[lb.pageIndex]) { state.lightbox = null; return ""; }
    const flat = shownFiles().flatMap((x) => x.pages.map((_, i) => [x, i]));
    const pos = flat.findIndex(([x, i]) => x === f && i === lb.pageIndex);
    const p = f.pages[lb.pageIndex];
    const off = skipped(f, lb.pageIndex);
    return `<div class="tp-lightbox-bar"><span>${esc(f.name)} · page ${lb.pageIndex + 1}/${f.pages.length}${off ? " · skipped, won't print" : ""} · ${WIDTH_DOTS} × ${p.h} dots · ${(p.h / DOTS_PER_MM).toFixed(0)} mm</span>
      <div class="tp-row"><button class="tp-btn" data-action="skip" data-file="${lb.fileIndex}" data-page="${lb.pageIndex}" title="Delete key" ${printing() ? "disabled" : ""}>${off ? "Print this page" : "Skip this page"}</button><button class="tp-btn tp-btn--icon" data-action="lb-step" data-value="-1" aria-label="Previous page" ${pos <= 0 ? "disabled" : ""}>${icon("left")}</button><button class="tp-btn tp-btn--icon" data-action="lb-step" data-value="1" aria-label="Next page" ${pos >= flat.length - 1 ? "disabled" : ""}>${icon("right")}</button><button class="tp-btn" data-action="lb-close">Close</button></div></div>
      <div class="tp-lightbox-body" data-action="lb-close"><img src="${thumb(f, lb.pageIndex, true)}" style="aspect-ratio:${WIDTH_DOTS}/${p.h};background-image:url('${thumb(f, lb.pageIndex)}')" alt="Page ${pos + 1} at printed resolution" draggable="false"></div>`;
  }

  // Only rewrite a region when its markup changed, so polling never steals focus or hover.
  function region(el, html) { if (el._html !== html) { el.innerHTML = html; el._html = html; } }
  let drawQueued = false;
  let lastZoom = null;       // the sheet last seen full size: focus returns to it
  function draw() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(() => {
      drawQueued = false;
      region($("pill"), viewPill());
      region($("conn"), viewConn());
      region($("settings"), viewSettings());
      region($("main"), viewMain());
      region($("foot"), viewFoot());
      region($("lightbox"), viewLightbox());   // may close it if the page went away
      const opened = state.lightbox && $("lightbox").hidden, closed = !state.lightbox && !$("lightbox").hidden;
      $("lightbox").hidden = !state.lightbox;
      if (opened) $("lightbox").querySelector('.tp-btn[data-action="lb-close"]').focus();
      if (closed && lastZoom) document.querySelector(`[data-action="zoom"][data-file="${lastZoom.fileIndex}"][data-page="${lastZoom.pageIndex}"]`)?.focus({ preventScroll: true });
      // Seen from another tab while a print waits for paper.
      const j = job();
      const title = resumable() ? `${j.state === "waiting" ? "Load sheet" : "Problem with sheet"} ${j.page + 1} of ${j.total} · Thermal` : "Thermal · Phomemo M08F";
      if (document.title !== title) document.title = title;
    });
  }

  // ---- interaction ---------------------------------------------------------

  function setSetting(key, value) {
    if (settings[key] === value) return;
    settings[key] = value;
    save("thermal.settings", settings);
    if (RENDER_KEYS.includes(key)) state.files.filter((f) => f.id && f.status !== "uploading").forEach(queueRender);
    draw();
  }

  function toggleSkip(fileIndex, pageIndex) {
    const f = state.files[fileIndex];
    if (!f || printing()) return;
    f.skip = skipped(f, pageIndex) ? f.skip.filter((i) => i !== pageIndex) : [...f.skip, pageIndex];
    draw();
  }

  function stepLightbox(d) {
    const flat = shownFiles().flatMap((x) => x.pages.map((_, i) => [x, i]));
    const lb = state.lightbox;
    const pos = flat.findIndex(([x, i]) => x === state.files[lb.fileIndex] && i === lb.pageIndex) + d;
    if (pos < 0 || pos >= flat.length) return;
    state.lightbox = lastZoom = { fileIndex: state.files.indexOf(flat[pos][0]), pageIndex: flat[pos][1] };
    draw();
  }

  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-action]");
    if (!el || el.disabled) return;
    const v = el.dataset.value;
    switch (el.dataset.action) {
      case "pick": $("picker").click(); break;
      case "print": startPrint(); break;
      case "test": testPage(); break;
      case "ble-check": checkBle(); break;
      case "ble-ask-again": askBleAgain(); break;
      case "ble-settings": postJSON("/api/ble/settings", {}).catch((e) => { state.notice = `Couldn't open System Settings: ${e.message}`; draw(); }); break;
      case "cancel": cancelJob(); break;
      case "next-sheet": nextSheet(); break;
      case "retry": state.status = null; draw(); poll(); break;
      case "notice-dismiss": state.notice = null; draw(); break;
      case "dismiss": state.dismissedJob = job().started; save("thermal.dismissed", state.dismissedJob); draw(); break;
      case "via": setSetting("via", v); break;
      case "density": setSetting("density", Number(v)); break;
      case "dither": setSetting("dither", v || null); break;
      case "fit": setSetting("fit", v); break;
      case "copies": setSetting("copies", Math.max(1, Math.min(99, settings.copies + Number(v)))); break;
      case "remove": e.stopPropagation(); removeFile(state.files[Number(el.dataset.index)]); break;
      case "clear": [...state.files].forEach(removeFile); break;
      case "select": { const f = state.files[Number(el.dataset.index)]; state.selected = state.selected === f.id ? null : f.id; draw(); break; }
      case "mono": setSetting("mono", !!v); break;
      case "zoom": state.lightbox = lastZoom = { fileIndex: Number(el.dataset.file), pageIndex: Number(el.dataset.page) }; draw(); break;
      case "skip": e.stopPropagation(); toggleSkip(Number(el.dataset.file), Number(el.dataset.page)); break;
      case "unskip-all": state.files.forEach((f) => { f.skip = []; }); draw(); break;
      case "lb-step": e.stopPropagation(); stepLightbox(Number(v)); break;
      case "lb-close": if (e.target.tagName !== "IMG") { state.lightbox = null; draw(); } break;
    }
  });
  document.addEventListener("change", (e) => { if (e.target.dataset.action === "media") setSetting("media", e.target.value); });
  document.addEventListener("keydown", (e) => {
    if (state.lightbox) {
      if (e.key === "Escape") { state.lightbox = null; draw(); }
      if (e.key === "ArrowRight") stepLightbox(1);
      if (e.key === "ArrowLeft") stepLightbox(-1);
      if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); toggleSkip(state.lightbox.fileIndex, state.lightbox.pageIndex); }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "p") e.preventDefault();
      return;
    }
    if ((e.key === "Enter" || e.key === " ") && e.target.dataset?.action === "pick") { e.preventDefault(); $("picker").click(); }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "p") {
      e.preventDefault();
      const b = document.querySelector('.tp-foot [data-action="print"], .tp-foot [data-action="next-sheet"]');
      if (b && !b.disabled) b.click();
    }
  });
  $("picker").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });

  // Paste: files (screenshots) or plain text become a print job.
  document.addEventListener("paste", (e) => {
    if (e.target.closest?.("input, textarea, select")) return;
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { addFiles(files); return; }
    const text = e.clipboardData?.getData("text/plain");
    if (text && text.trim()) addFiles([new File([text], "pasted-text.txt", { type: "text/plain" })]);
  });

  // Files dragged in from Finder: the whole window is the drop target.
  let dragDepth = 0;
  const isFileDrag = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  window.addEventListener("dragenter", (e) => { if (!isFileDrag(e)) return; dragDepth++; $("veil").hidden = false; });
  window.addEventListener("dragleave", (e) => { if (!isFileDrag(e)) return; if (--dragDepth <= 0) { dragDepth = 0; $("veil").hidden = true; } });
  window.addEventListener("dragover", (e) => { if (isFileDrag(e)) e.preventDefault(); });
  window.addEventListener("drop", (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault(); dragDepth = 0; $("veil").hidden = true;
    addFiles(e.dataTransfer.files);
  });

  // Reordering the queue: drag a row onto another.
  let dragFrom = null;
  document.addEventListener("dragstart", (e) => {
    const li = e.target.closest?.(".tp-file");
    if (!li) return;
    dragFrom = Number(li.dataset.index);
    li.classList.add("tp-file--dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/x-thermal-row", String(dragFrom));
  });
  document.addEventListener("dragover", (e) => {
    const li = dragFrom !== null && e.target.closest?.(".tp-file");
    if (!li) return;
    e.preventDefault();
    document.querySelectorAll(".tp-file--over").forEach((x) => x.classList.remove("tp-file--over", "tp-file--over-after"));
    // It lands after the row when dragged down, before it when dragged up: draw the line there.
    li.classList.add("tp-file--over");
    li.classList.toggle("tp-file--over-after", Number(li.dataset.index) > dragFrom);
  });
  document.addEventListener("drop", (e) => {
    const li = dragFrom !== null && e.target.closest?.(".tp-file");
    if (!li) return;
    e.preventDefault();
    const to = Number(li.dataset.index);
    const [moved] = state.files.splice(dragFrom, 1);
    state.files.splice(to, 0, moved);
    dragFrom = null;
    draw();
  });
  document.addEventListener("dragend", () => {
    dragFrom = null;
    document.querySelectorAll(".tp-file--over, .tp-file--dragging").forEach((x) => x.classList.remove("tp-file--over", "tp-file--over-after", "tp-file--dragging"));
  });

  draw();
  poll();
})();
