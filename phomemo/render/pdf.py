"""PDF -> 8-bit grey pages, rendered at exactly the printer's width.

Rendering straight to 1664 dots (about 201 dpi for A4) and switching off
anti-aliasing means every glyph is rasterised directly onto the printer's
dot grid. Rendering at 203 dpi and resizing afterwards, as many drivers do,
resamples text that is already sharp and leaves it smeared.
"""
from __future__ import annotations

from contextlib import contextmanager
from typing import Iterator

import fitz  # PyMuPDF
from PIL import Image

from .. import spec


SHRINK_MAX = 1.25     # how much taller than the sheet a page may be and still be shrunk onto it


@contextmanager
def _aa(level: int):
    """PyMuPDF's anti-aliasing level is process-global; scope the change."""
    before = fitz.TOOLS.show_aa_level()
    fitz.TOOLS.set_aa_level(level)
    try:
        yield
    finally:
        fitz.TOOLS.set_aa_level(before["text"])
        fitz.TOOLS.set_graphics_min_line_width(before["graphics_min_line_width"])


def _exact_width(img: Image.Image, width: int) -> Image.Image:
    """Rounding can give width+-1; pad or crop rather than resample."""
    if img.width == width:
        return img
    canvas = Image.new("L", (width, img.height), 255)
    canvas.paste(img.crop((0, 0, min(width, img.width), img.height)), (0, 0))
    return canvas


def pdf_pages(source: str | bytes, width: int = spec.WIDTH_DOTS,
              antialias: bool = False, sheet_height: int | None = None,
              ) -> Iterator[tuple[Image.Image, list[tuple[int, int, int, int]]]]:
    """Yield (grey page, image boxes) where boxes are (x0, y0, x1, y1) in dots.

    The boxes let the caller dither photos while thresholding the text around
    them; no single dither suits a page that has both.

    sheet_height: a page only a little taller than this (A4 on Letter paper, or
    Legal on A4) is shrunk to fit and centred, instead of spilling its last few
    lines onto a second sheet. Much taller ones, like a long receipt, keep the
    full width and span sheets.
    """
    doc = fitz.open("pdf", source) if isinstance(source, (bytes, bytearray)) else fitz.open(source)
    with doc, _aa(8 if antialias else 0):
        if not antialias:
            # Hairlines thinner than one dot vanish on thermal paper; make
            # every stroke at least ~1 dot wide at this zoom.
            fitz.TOOLS.set_graphics_min_line_width(0.4)
        for page in doc:
            zoom = width / page.rect.width
            tall = page.rect.height * zoom
            shrink = sheet_height is not None and sheet_height < tall <= sheet_height * SHRINK_MAX
            if shrink:
                zoom *= sheet_height / tall
            pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom),
                                  colorspace=fitz.csGRAY, alpha=False)
            img, left = Image.frombytes("L", (pix.width, pix.height), pix.samples), 0
            if shrink:
                left = max(0, (width - img.width) // 2)
                sheet = Image.new("L", (width, sheet_height), 255)
                sheet.paste(img, (left, 0))        # paste also clips a rounded-up last row
                img = sheet
            img = _exact_width(img, width)
            boxes = []
            for info in page.get_image_info():
                # reported as if the page weren't rotated; the pixels are
                r = fitz.Rect(info["bbox"]) * page.rotation_matrix & page.rect
                if r.is_empty:
                    continue
                boxes.append((max(0, left + int(r.x0 * zoom)), max(0, int(r.y0 * zoom)),
                              min(img.width, left + int(r.x1 * zoom + 0.999)),
                              min(img.height, int(r.y1 * zoom + 0.999))))
            yield img, boxes
