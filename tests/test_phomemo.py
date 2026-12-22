from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest
from PIL import Image, ImageChops

from phomemo import escpos, job, raster, render, spec, testpage
from escpos_decode import decode



# -- protocol bytes: must match the hardware-verified reference driver --------

def test_escpos_bytes_match_reference():
    assert escpos.initialize() == b"\x1b\x40"
    assert escpos.density(5) == b"\x1d\x28\x4b\x02\x00\x31\x05"
    assert escpos.density(99) == b"\x1d\x28\x4b\x02\x00\x31\x08"   # clamped
    assert escpos.density(0) == b"\x1d\x28\x4b\x02\x00\x31\x01"
    assert escpos.feed(3) == b"\x1b\x64\x03"
    assert escpos.cut("full") == b"\x1d\x56\x00"
    assert escpos.cut("partial") == b"\x1d\x56\x01"
    assert escpos.cut("none") == b""
    hdr = escpos.raster_block(208, 255, bytes(208 * 255))[:8]
    assert hdr == b"\x1d\x76\x30\x00" + bytes([208, 0, 255, 0])


def test_raster_block_rejects_wrong_payload_size():
    with pytest.raises(ValueError):
        escpos.raster_block(208, 2, bytes(10))


# -- bit packing --------------------------------------------------------------

def test_pack_bit_order_and_polarity():
    img = Image.new("1", (16, 1), 255)
    img.putpixel((0, 0), 0)      # leftmost dot black -> MSB of byte 0
    img.putpixel((15, 0), 0)     # rightmost dot black -> LSB of byte 1
    assert raster.pack(img) == bytes([0x80, 0x01])


def test_pack_rejects_unaligned_width():
    with pytest.raises(ValueError):
        raster.pack(Image.new("1", (12, 1), 255))


def test_bands_respect_firmware_limit():
    img = Image.new("1", (spec.WIDTH_DOTS, 600), 255)
    bands = list(raster.bands(img))
    assert [h for _, h, _ in bands] == [255, 255, 90]
    assert all(wb == spec.BYTES_PER_LINE for wb, _, _ in bands)


# -- pagination ---------------------------------------------------------------

def test_sheet_pages_are_padded_to_exact_sheet_height():
    a4 = spec.page_height_dots("a4")
    tall = Image.new("1", (spec.WIDTH_DOTS, a4 + 100), 0)
    pages = render.paginate(tall, a4)
    assert len(pages) == 2
    assert all(p.size == (spec.WIDTH_DOTS, a4) for p in pages)
    # padding on the last sheet is white
    assert pages[1].getpixel((10, a4 - 1)) == 255


def test_continuous_media_trims_trailing_white():
    img = Image.new("1", (spec.WIDTH_DOTS, 1000), 255)
    img.paste(0, (0, 0, 50, 100))
    (page,) = render.paginate(img, None)
    assert 100 <= page.height <= 100 + spec.mm_to_dots(4)


# -- type detection -----------------------------------------------------------

@pytest.mark.parametrize("name,ctype,kind", [
    ("a.pdf", None, "pdf"), ("a.MD", None, "markdown"), ("a.txt", None, "text"),
    ("a.jpeg", None, "image"), ("job-17", "application/pdf", "pdf"),
    ("job-18", "image/png", "image"), ("job-19", "text/plain", "text"),
    ("a.csv", None, "csv"), ("a.TSV", None, "csv"), ("job-20", "text/csv", "csv"),
])
def test_detect_kind(name, ctype, kind):
    assert render.detect_kind(name, ctype) == kind


def test_detect_kind_sniffs_untyped_spool_files(tmp_path, samples):
    for src, kind in (("invoice.pdf", "pdf"), ("photo.jpg", "image"), ("notes.md", "text")):
        f = tmp_path / f"job-{kind}"            # no extension, like a spool file
        f.write_bytes((samples / src).read_bytes())
        assert render.detect_kind(str(f), "application/octet-stream") == kind


def test_detect_kind_unknown():
    with pytest.raises(ValueError):
        render.detect_kind("mystery.xyz")


# -- full renders -------------------------------------------------------------

@pytest.mark.parametrize("sample", ["notes.md", "invoice.pdf", "photo.jpg"])
def test_every_page_is_print_ready(sample, samples):
    pages = render.render(str(samples / sample))
    assert pages
    for p in pages:
        assert p.mode == "1"
        assert p.size == (spec.WIDTH_DOTS, spec.page_height_dots("a4"))


def test_text_renders_and_paginates(tmp_path):
    f = tmp_path / "long.txt"
    f.write_text("\n\n".join(f"Paragraph {i}. " + "words " * 60 for i in range(80)))
    pages = render.render(str(f))
    assert len(pages) > 1


def _black_fraction(img1, box):
    region = img1.crop(box).convert("L")
    hist = region.histogram()
    return hist[0] / (region.width * region.height)


def test_hybrid_dithers_photo_but_not_text(samples):
    """The invoice photo region must contain a real mix of dots (dithered),
    while hybrid must leave the text identical to a pure threshold render."""
    path = str(samples / "invoice.pdf")
    hyb = render.render(path)[0]
    thr = render.render(path, render.RenderOptions(dither="threshold"))[0]
    photo_box = (200, 900, 1400, 1700)
    text_box = (100, 100, 1500, 800)
    frac = _black_fraction(hyb, photo_box)
    assert 0.05 < frac < 0.95
    assert ImageChops.difference(hyb.crop(text_box).convert("L"),
                                 thr.crop(text_box).convert("L")).getbbox() is None


# -- end to end: the bytes decode back to exactly the pixels we rendered ------

@pytest.mark.parametrize("sample", ["notes.md", "invoice.pdf", "photo.jpg"])
def test_job_round_trip_is_pixel_exact(sample, samples):
    pages = render.render(str(samples / sample))
    data = job.build(pages, job.JobOptions(density=6))
    cmds, img = decode(data)
    assert cmds[0] == ("init",)
    assert cmds[1] == ("density", 6)
    assert cmds[-1] == ("feed", 0)        # sheets are pre-padded, no feed
    assert all(c[1] == spec.BYTES_PER_LINE for c in cmds if c[0] == "raster")
    assert all(c[2] <= spec.MAX_BLOCK_LINES for c in cmds if c[0] == "raster")
    expected = Image.new("1", (spec.WIDTH_DOTS, sum(p.height for p in pages)), 255)
    y = 0
    for p in pages:
        expected.paste(p, (0, y)); y += p.height
    assert ImageChops.difference(img.convert("L"), expected.convert("L")).getbbox() is None


def test_copies_repeat_pages_not_header(samples):
    pages = render.render(str(samples / "notes.md"))
    cmds, img = decode(job.build(pages, job.JobOptions(copies=3)))
    assert [c[0] for c in cmds].count("init") == 1
    sheet = spec.page_height_dots("a4")
    # whole sheets until the last page, which ends at its content (paper sensor)
    assert 2 * sheet < img.height < 3 * sheet


def test_build_rejects_wrong_width():
    with pytest.raises(ValueError):
        job.build([Image.new("1", (800, 10), 255)], job.JobOptions())


def test_calibration_page_is_print_ready():
    page = testpage.build(density=4)
    assert page.mode == "1" and page.width == spec.WIDTH_DOTS


# -- the macOS print-dialog hook ----------------------------------------------

def test_ipp_job_hook_dry_run(tmp_path, samples):
    out = tmp_path / "job.bin"
    hook = Path(sys.executable).with_name("phomemo-ipp-job")
    env = dict(os.environ, CONTENT_TYPE="application/pdf", IPP_COPIES="2",
               IPP_MEDIA="iso_a4_210x297mm", PHOMEMO_DENSITY="7",
               PHOMEMO_DRY_RUN=str(out))
    r = subprocess.run([str(hook), str(samples / "invoice.pdf")], env=env,
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert "INFO:" in r.stderr
    cmds, img = decode(out.read_bytes())
    assert ("density", 7) in cmds
    sheet = spec.page_height_dots("a4")
    assert sheet < img.height <= 2 * sheet


def test_ipp_job_hook_pads_to_loaded_sheet_not_dialog_choice(tmp_path, samples):
    """Dialog says Letter, A4 is loaded: pages must break on A4 boundaries."""
    out = tmp_path / "job.bin"
    hook = Path(sys.executable).with_name("phomemo-ipp-job")
    env = dict(os.environ, CONTENT_TYPE="application/pdf", IPP_MEDIA="na_letter_8.5x11in",
               IPP_COPIES="2", PHOMEMO_MEDIA="a4", PHOMEMO_DRY_RUN=str(out))
    r = subprocess.run([str(hook), str(samples / "invoice.pdf")], env=env,
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert "laid out for letter, printing on a4 sheets" in r.stderr
    _, img = decode(out.read_bytes())
    # copy 1 is padded to a whole A4 sheet (not Letter), so copy 2 starts past it
    assert img.height > spec.page_height_dots("a4")


def test_ipp_job_hook_reports_missing_printer(tmp_path, samples):
    hook = Path(sys.executable).with_name("phomemo-ipp-job")
    env = {k: v for k, v in os.environ.items() if k != "PHOMEMO_DRY_RUN"}
    env["CONTENT_TYPE"] = "application/pdf"
    env["PHOMEMO_DEVICE"] = "/dev/cu.does-not-exist"   # never reach real hardware
    r = subprocess.run([str(hook), str(samples / "invoice.pdf")], env=env,
                       capture_output=True, text=True)
    assert r.returncode == 1
    assert "ERROR:" in r.stderr


# -- Bluetooth LE: decision logic only (no radio in tests) --------------------

class _C:
    def __init__(self, uuid, props):
        self.uuid, self.properties = uuid, props


class _S:
    def __init__(self, *chars):
        self.characteristics = list(chars)


def _u(short):
    return f"0000{short}-0000-1000-8000-00805f9b34fb"


def test_ble_prefers_phomemo_write_characteristic():
    from phomemo import ble
    services = [_S(_C(_u("2a00"), ["read"])),
                _S(_C(_u("ff01"), ["notify"]), _C(_u("ff03"), ["write-without-response"]),
                   _C(_u("ff02"), ["write-without-response", "write"]))]
    assert ble.pick_write_char(services).uuid == _u("ff02")


def test_ble_falls_back_to_any_fast_write_channel():
    from phomemo import ble
    services = [_S(_C(_u("aa01"), ["write"]), _C(_u("aa02"), ["write-without-response"]))]
    assert ble.pick_write_char(services).uuid == _u("aa02")
    assert ble.pick_write_char([_S(_C(_u("bb01"), ["read", "notify"]))]) is None


def test_ble_chunks_cover_stream_exactly():
    from phomemo import ble
    data = bytes(range(256)) * 10
    parts = list(ble.chunks(data, 244))
    assert b"".join(parts) == data and max(map(len, parts)) == 244


@pytest.mark.parametrize("name,hit", [("M08F-1A2B", True), ("Phomemo_M08F", True),
                                      ("AirPods Pro", False), (None, False)])
def test_ble_printer_name_matching(name, hit):
    from phomemo import ble
    assert ble.looks_like_printer(name) is hit


def test_last_sheet_ends_at_content_but_earlier_sheets_stay_whole(samples):
    """The M08F can't print the bottom ~36 mm of a sheet (paper sensor): ending
    the job there would leave the sheet stuck. Only the final page is trimmed."""
    pages = render.render(str(samples / "notes.md"))
    seq = job.sequence(pages, copies=2, media="a4")
    sheet = spec.page_height_dots("a4")
    assert seq[0].height == sheet
    assert seq[-1].height < sheet
    assert job.sequence(pages, copies=1, media="continuous")[-1].height == pages[-1].height


# -- CSV ----------------------------------------------------------------------

def test_csv_table_drops_empty_columns_and_aligns_numbers():
    from phomemo.render import markdown
    html = markdown.csv_to_html(
        "\ufeffID,Title,Subtitle,Amount\n"
        'tx_1,"Uber, Washington",,-18.05\n'
        "tx_2,Amtrak,,\"-1,212.40\"\n\n")
    assert "Subtitle" not in html and "\ufeff" not in html
    assert "<td>Uber, Washington</td>" in html
    assert "<td class=num>-1,212.40</td>" in html and "<td>tx_1</td>" in html
    assert "2 rows" in html


def test_csv_semicolons_and_tabs():
    from phomemo.render import markdown
    assert "<td>b</td>" in markdown.csv_to_html("x;y\na;b\n")
    assert "<td>b</td>" in markdown.csv_to_html("x\ty\na\tb\n")


def test_wide_csv_turns_sideways_instead_of_clipping(tmp_path):
    import fitz
    from phomemo.render import markdown
    narrow = "a,b\n1,2\n"
    wide = ",".join(f"Column heading {i}" for i in range(14)) + "\n" + \
        ",".join(f"value {i} with text" for i in range(14)) + "\n"
    assert fitz.open("pdf", markdown.csv_to_pdf(narrow))[0].rotation == 0
    assert fitz.open("pdf", markdown.csv_to_pdf(wide))[0].rotation == 90
    f = tmp_path / "wide.csv"
    f.write_text(wide)
    pages = render.render(str(f))
    assert pages and all(p.size == (spec.WIDTH_DOTS, spec.page_height_dots("a4")) for p in pages)


# -- CLI: one job per sheet -----------------------------------------------------

def _cli_print(monkeypatch, tmp_path, answers, media="a4", dry=False):
    """Run `phomemo print` on a 3-page file with a fake port and fake prompts."""
    from phomemo import cli
    md = tmp_path / "three.md"
    md.write_text("\n\n".join(f"# Page {i}\n\n" + "line\n\n" * 90 for i in range(3)))
    sent, asked = [], []
    monkeypatch.setattr(cli, "_send", lambda data, a: sent.append(data))
    monkeypatch.setattr(cli, "_ask_next_sheet", lambda n, total: asked.append(n) or answers.pop(0))
    args = ["print", str(md), "--media", media, "--device", "/dev/null"]
    if dry:
        args += ["--dry-run"]
    assert cli.main(args) == 0
    return sent, asked


def test_cli_prints_each_sheet_after_asking(monkeypatch, tmp_path):
    sent, asked = _cli_print(monkeypatch, tmp_path, [True] * 10)
    assert len(sent) >= 2 and len(sent) == len(asked)
    for data in sent:                       # every job is exactly one sheet, trimmed
        _, img = decode(data)
        assert img.height <= spec.page_height_dots("a4")


def test_cli_q_stops_between_sheets(monkeypatch, tmp_path):
    sent, asked = _cli_print(monkeypatch, tmp_path, [True, False])
    assert len(sent) == 1 and asked == [1, 2]


def test_cli_without_a_terminal_sends_one_job(monkeypatch, tmp_path):
    sent, _ = _cli_print(monkeypatch, tmp_path, [None])
    assert len(sent) == 1


def test_cli_dry_run_and_continuous_are_one_job(monkeypatch, tmp_path):
    assert len(_cli_print(monkeypatch, tmp_path, [], dry=True)[0]) == 1
    assert len(_cli_print(monkeypatch, tmp_path, [], media="continuous")[0]) == 1


def test_cli_q_at_the_first_prompt_prints_nothing(monkeypatch, tmp_path):
    sent, asked = _cli_print(monkeypatch, tmp_path, [False])
    assert sent == [] and asked == [1]


@pytest.mark.skipif(sys.platform == "win32", reason="needs a pty")
@pytest.mark.parametrize("typed,answer", [("\\n", True), ("q\\n", False), ("\\x04", False)])
def test_cli_really_asks_on_a_terminal(typed, answer):
    """On an actual terminal: opening /dev/tty "r+" fails, which looked like
    having no terminal, so every sheet went out as one job."""
    script = f"""if 1:
        import os, pty, sys, time
        pid, fd = pty.fork()
        if pid == 0:
            from phomemo import cli
            print("ANSWER", cli._ask_next_sheet(1, 2), flush=True)
            os._exit(0)
        out = b""
        while b"q stops" not in out:
            out += os.read(fd, 1000)
        os.write(fd, b"{typed}")
        try:
            while b"ANSWER" not in out or not out.endswith(b"\\n"):
                out += os.read(fd, 1000)
        except OSError:
            pass
        sys.stdout.write(out.decode())"""
    r = subprocess.run([sys.executable, "-W", "ignore", "-c", script], capture_output=True,
                       text=True, timeout=30)
    assert f"ANSWER {answer}" in r.stdout, r.stdout + r.stderr


# -- CLI: mistakes get a message, not a traceback ---------------------------------

@pytest.mark.parametrize("name,content", [("gone.pdf", None), ("bad.pdf", "junk"), ("bad.png", "junk")])
def test_cli_unreadable_files(tmp_path, capsys, name, content):
    from phomemo import cli
    if content:
        (tmp_path / name).write_text(content)
    assert cli.main(["print", str(tmp_path / name), "--dry-run"]) == 2
    assert name in capsys.readouterr().err


def test_cli_preview_only_never_prints(monkeypatch):
    from phomemo import cli
    monkeypatch.setattr(cli, "_send", lambda *a: pytest.fail("printed"))
    assert cli.main(["test", "--preview-only"]) == 2


def test_cli_previews_of_same_named_files_are_all_kept(tmp_path):
    from phomemo import cli
    for n in ("a.md", "a.txt"):
        (tmp_path / n).write_text(n)
    assert cli.main(["preview", str(tmp_path / "a.md"), str(tmp_path / "a.txt"),
                     "-o", str(tmp_path / "out")]) == 0
    assert len(list((tmp_path / "out").iterdir())) == 2


def test_stdin_is_text_unless_told_otherwise(monkeypatch):
    import io
    monkeypatch.setattr(sys, "stdin", io.StringIO("a,b\n1,2\n"))
    assert render.detect_kind("-") == "text" and render.render("-", kind="csv")
    with pytest.raises(ValueError, match="standard input"):
        render.render("-", kind="pdf")


# -- rendering --------------------------------------------------------------------

def _pdf(path, width, height, pages=1, rotation=0, image=None):
    import fitz
    doc = fitz.open()
    for _ in range(pages):
        page = doc.new_page(width=width, height=height)
        page.insert_text((50, height - 20), "last line")
        if image:
            page.insert_image(fitz.Rect(50, 50, 250, 250), stream=image)
        page.set_rotation(rotation)
    doc.save(path)
    return str(path)


def test_slightly_tall_pdf_pages_shrink_onto_the_sheet(tmp_path):
    letter = render.RenderOptions(media="letter")
    a4 = render.render(_pdf(tmp_path / "a4.pdf", 595, 842, pages=3), letter)
    assert len(a4) == 3 and {p.size for p in a4} == {(1664, spec.page_height_dots("letter"))}
    assert raster.trim_bottom(a4[0]).height > 2100                # the last line is on it
    assert len(render.render(_pdf(tmp_path / "legal.pdf", 612, 1008))) == 1
    assert len(render.render(_pdf(tmp_path / "receipt.pdf", 200, 1000))) > 1   # readable, not shrunk


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_photo_boxes_follow_page_rotation(tmp_path, rotation):
    import io
    from phomemo.render import pdf
    buf = io.BytesIO()
    Image.new("RGB", (100, 100), (0, 0, 0)).save(buf, "PNG")
    path = _pdf(tmp_path / "r.pdf", 600, 800, rotation=rotation, image=buf.getvalue())
    [(grey, [(x0, y0, x1, y1)])] = pdf.pdf_pages(path)
    inside = grey.crop((x0 + 3, y0 + 3, x1 - 3, y1 - 3))
    assert inside.getextrema() == (0, 0) and x1 - x0 > 200


def test_16_bit_images_keep_their_greys(tmp_path):
    deep = Image.new("I;16", (300, 200))
    deep.putdata([x * 65535 // 299 for _ in range(200) for x in range(300)])
    deep.save(tmp_path / "deep.png")
    from phomemo.render import images
    grey = images.load(str(tmp_path / "deep.png"))
    assert grey.mode == "L" and [grey.getpixel((x, 5)) for x in (0, 299)] == [0, 255]
    assert 120 < grey.getpixel((150, 5)) < 135


def test_plain_text_keeps_indentation_and_columns():
    from phomemo.render import markdown as md
    out = md.text_to_html("name    qty\n\tx <b>")
    assert "name\u00a0\u00a0\u00a0 qty" in out and "\u00a0" * 7 + " x &lt;b&gt;" in out


def test_text_encodings(tmp_path):
    for enc in ("utf-8", "utf-8-sig", "utf-16", "cp1252"):
        (tmp_path / "f").write_bytes("tea,£3\r\ncafé".encode(enc))
        assert render._read_text(str(tmp_path / "f")) == "tea,£3\ncafé", enc


def test_sniffing_text_cut_mid_character(tmp_path):
    (tmp_path / "f").write_text("a" * 511 + "é and more", encoding="utf-8")
    assert render.detect_kind(str(tmp_path / "f")) == "text"


def test_csv_doubled_quotes_far_down():
    from phomemo.render import markdown as md
    text = "a,b\n" + '"x, y",1\n' * 600 + '"say ""hi"", ok",2\n'
    assert "<td>say &quot;hi&quot;, ok</td>" in md.csv_to_html(text)


def test_layout_that_cannot_fit_is_an_error_not_a_hang():
    from phomemo.render import markdown as md
    with pytest.raises(ValueError, match="margin"):
        md.html_to_pdf("<p>hi</p>", margin_mm=150)
    with pytest.raises(ValueError, match="too large"):
        md.html_to_pdf("<p>hi</p>", font_size=3000)


def test_a_bad_byte_does_not_garble_a_utf8_file(tmp_path):
    (tmp_path / "f").write_bytes("Café – naïve “quotes” £3\n".encode() * 3 + b"cut \xc3")
    text = render._read_text(str(tmp_path / "f"))
    assert text.startswith("Café – naïve “quotes” £3\n") and text.endswith("cut \ufffd")


@pytest.mark.parametrize("mono", [True, False])
@pytest.mark.parametrize("indent", [" " * 72, " " * 200, "\t" * 12])
def test_deeply_indented_text_is_never_lost(indent, mono):
    import fitz
    from phomemo.render import markdown as md
    page = fitz.open("pdf", md.html_to_pdf(md.text_to_html(indent + "Signature of tenant", mono)))[0]
    words = {w[4]: w[2] for w in page.get_text("words")}
    assert {"Signature", "of", "tenant"} <= set(words) and max(words.values()) <= page.rect.width - 30
