#!/usr/bin/env python3
"""Generate transparent dual-theme vector SVG brand banners for xstatusline.

Replicates the exact 3-row Geometric Half-Block `X  STATUSLINE` wordmark from
`src/tui/components/BrandBanner.tsx` (49 columns x 6 half-block sub-rows,
5 active sub-rows) and the perceptually uniform OKLab 2D diagonal gradient from
`src/tui/style/gradient.ts` (`xWeight=0.78`, `yWeight=0.22`,
`verticalLightnessShift=0.045`).

Outputs:
  - assets/banner-dark.svg  (GitHub Dark `#0d1117`: TUI Aurora Prism + starlight X glow)
  - assets/banner-light.svg (GitHub Light `#ffffff`: daylight high-contrast Aurora Prism)

Zero third-party dependencies (Python 3.11+ standard library only; uses `math.cbrt`).
"""

from __future__ import annotations

import math
import re
import xml.etree.ElementTree as ET
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
BRAND_BANNER_PATH = REPO_ROOT / "src" / "tui" / "components" / "BrandBanner.tsx"
GRADIENT_PATH = REPO_ROOT / "src" / "tui" / "style" / "gradient.ts"
ASSETS_DIR = REPO_ROOT / "assets"

# Exact OKLab 2D diagonal shading parameters matching `buildGradient2DSpans` in gradient.ts
X_WEIGHT = 0.78
Y_WEIGHT = 0.22
VERTICAL_LIGHTNESS_SHIFT = 0.045

# Daylight-calibrated high-contrast Aurora palettes for GitHub Light (#ffffff)
LIGHT_MARK_PALETTE: tuple[str, ...] = ("#0284c7", "#0891b2", "#0369a1")
LIGHT_WORD_PALETTE: tuple[str, ...] = (
    "#0284c7",
    "#2563eb",
    "#4f46e5",
    "#7c3aed",
    "#c026d3",
    "#db2777",
)

# Geometry calibration:
# 49 columns x 12px = 588px width; 5 active half-block sub-rows x 12px = 60px height
# (6th half-block sub-row is blank in BrandBanner.tsx, giving exact 1:2 terminal char cells
# and a crisp 60x60 45-degree geometric X). Symmetrical 16px/12px padding -> 620x84 viewBox.
CELL_WIDTH = 12.0
SUBROW_HEIGHT = 12.0
PAD_X = 16.0
PAD_Y = 12.0
CORNER_RADIUS = 1.3
SEAM_BLEED = 0.5


def clamp01(value: float) -> float:
    return 0.0 if value <= 0.0 else (1.0 if value >= 1.0 else value)


def clamp_byte(value: float) -> int:
    # Matches JS Math.round for non-negative color channels (half towards +infinity).
    return max(0, min(255, int(math.floor(value + 0.5))))


def parse_hex_color(hex_color: str) -> tuple[int, int, int]:
    clean = hex_color.lstrip("#")
    if len(clean) == 3:
        clean = "".join(ch * 2 for ch in clean)
    if len(clean) != 6:
        raise ValueError(f"Invalid hex color: {hex_color!r}")
    return (int(clean[0:2], 16), int(clean[2:4], 16), int(clean[4:6], 16))


def rgb_to_hex(rgb: tuple[int, int, int]) -> str:
    return f"#{clamp_byte(rgb[0]):02x}{clamp_byte(rgb[1]):02x}{clamp_byte(rgb[2]):02x}"


def srgb_to_linear(channel: float) -> float:
    n = clamp01(channel / 255.0)
    return n / 12.92 if n <= 0.04045 else ((n + 0.055) / 1.055) ** 2.4


def linear_to_srgb(linear: float) -> int:
    n = clamp01(linear)
    s = 12.92 * n if n <= 0.0031308 else 1.055 * (n ** (1.0 / 2.4)) - 0.055
    return clamp_byte(s * 255.0)


def rgb_to_oklab(rgb: tuple[int, int, int]) -> tuple[float, float, float]:
    r = srgb_to_linear(rgb[0])
    g = srgb_to_linear(rgb[1])
    b = srgb_to_linear(rgb[2])

    l_c = math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    m_c = math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    s_c = math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)

    return (
        0.2104542553 * l_c + 0.793617785 * m_c - 0.0040720468 * s_c,
        1.9779984951 * l_c - 2.428592205 * m_c + 0.4505937099 * s_c,
        0.0259040371 * l_c + 0.7827717662 * m_c - 0.808675766 * s_c,
    )


def oklab_to_rgb(lab: tuple[float, float, float]) -> tuple[int, int, int]:
    L, a, b = lab
    l_c = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    m_c = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    s_c = (L - 0.0894841775 * a - 1.291485548 * b) ** 3

    return (
        linear_to_srgb(+4.0767416621 * l_c - 3.3077115913 * m_c + 0.2309699292 * s_c),
        linear_to_srgb(-1.2684380046 * l_c + 2.6097574011 * m_c - 0.3413193965 * s_c),
        linear_to_srgb(-0.0041960863 * l_c - 0.7034186147 * m_c + 1.707614701 * s_c),
    )


def sample_gradient_oklab_hex(
    stops: tuple[str, ...] | list[str],
    t: float,
    lightness_delta: float = 0.0,
) -> str:
    valid = [parse_hex_color(s) for s in stops]
    if not valid:
        raise ValueError("Gradient stops must not be empty")
    if len(valid) == 1:
        if lightness_delta == 0.0:
            return rgb_to_hex(valid[0])
        lab = rgb_to_oklab(valid[0])
        return rgb_to_hex(oklab_to_rgb((clamp01(lab[0] + lightness_delta), lab[1], lab[2])))

    clamped = clamp01(t)
    scaled = clamped * (len(valid) - 1)
    idx = min(len(valid) - 2, int(math.floor(scaled)))
    frac = scaled - idx

    lab_a = rgb_to_oklab(valid[idx])
    lab_b = rgb_to_oklab(valid[idx + 1])
    return rgb_to_hex(
        oklab_to_rgb(
            (
                clamp01(lab_a[0] + (lab_b[0] - lab_a[0]) * frac + lightness_delta),
                lab_a[1] + (lab_b[1] - lab_a[1]) * frac,
                lab_a[2] + (lab_b[2] - lab_a[2]) * frac,
            )
        )
    )


def extract_ts_string_array(source: str, const_name: str) -> list[str]:
    match = re.search(rf"export const {re.escape(const_name)}\s*=\s*\[(.*?)\]\s*as const", source, re.S)
    if not match:
        raise RuntimeError(f"Failed to locate `{const_name}` in {BRAND_BANNER_PATH}")
    return re.findall(r"'([^']*)'", match.group(1))


def extract_palette(source: str, palette_name: str) -> tuple[str, ...]:
    match = re.search(rf"\b{re.escape(palette_name)}\s*:\s*\[(.*?)\]", source, re.S)
    if not match:
        raise RuntimeError(f"Failed to locate palette `{palette_name}` in {GRADIENT_PATH}")
    stops = tuple(re.findall(r"'(#[0-9a-fA-F]{6})'", match.group(1)))
    if not stops:
        raise RuntimeError(f"Palette `{palette_name}` has no valid hex stops")
    return stops


def load_wordmark_definition() -> tuple[list[str], list[str], int]:
    source = BRAND_BANNER_PATH.read_text(encoding="utf-8")
    mark_rows = extract_ts_string_array(source, "BRAND_MARK_X_ROWS")
    word_rows = extract_ts_string_array(source, "BRAND_WORD_ROWS")

    gap_match = re.search(r"export const BRAND_MARK_GAP\s*=\s*'([^']*)'", source)
    if not gap_match:
        raise RuntimeError(f"Failed to locate `BRAND_MARK_GAP` in {BRAND_BANNER_PATH}")
    gap_cols = len(gap_match.group(1))

    width_match = re.search(r"export const BRAND_WORDMARK_WIDTH\s*=\s*(\d+)", source)
    if not width_match:
        raise RuntimeError(f"Failed to locate `BRAND_WORDMARK_WIDTH` in {BRAND_BANNER_PATH}")
    expected_width = int(width_match.group(1))

    mark_cols = max(len(row) for row in mark_rows)
    word_cols = max(len(row) for row in word_rows)
    total_cols = mark_cols + gap_cols + word_cols
    if len(mark_rows) != 3 or len(word_rows) != 3 or total_cols != expected_width:
        raise RuntimeError(
            f"Unexpected wordmark dimensions: mark={len(mark_rows)}x{mark_cols}, "
            f"gap={gap_cols}, word={len(word_rows)}x{word_cols}, expected_width={expected_width}"
        )
    return mark_rows, word_rows, gap_cols


def load_dark_palettes() -> tuple[tuple[str, ...], tuple[str, ...]]:
    source = GRADIENT_PATH.read_text(encoding="utf-8")
    return extract_palette(source, "auroraMark"), extract_palette(source, "aurora")


def rows_to_subcells(rows: list[str], col_offset: int = 0) -> set[tuple[int, int]]:
    """Decode half-block glyph rows (`▀`, `▄`, `█`, space) into active `(col, subrow)` cells."""
    cells: set[tuple[int, int]] = set()
    for row_idx, line in enumerate(rows):
        for col_idx, ch in enumerate(line):
            if ch == "▀":
                cells.add((col_offset + col_idx, 2 * row_idx))
            elif ch == "▄":
                cells.add((col_offset + col_idx, 2 * row_idx + 1))
            elif ch == "█":
                cells.add((col_offset + col_idx, 2 * row_idx))
                cells.add((col_offset + col_idx, 2 * row_idx + 1))
            elif ch != " ":
                raise ValueError(f"Unsupported glyph character {ch!r} at row {row_idx}, col {col_idx}")
    return cells


def fmt_num(value: float) -> str:
    text = f"{value:.2f}".rstrip("0").rstrip(".")
    return "0" if text == "-0" else text


def trace_orthogonal_paths(
    cells: set[tuple[int, int]],
    origin_x: float,
    origin_y: float,
    cell_w: float,
    sub_h: float,
    outer_radius: float,
) -> list[str]:
    """Trace each 4-connected orthogonal pixel component into a seamless SVG `<path>`.

    Contiguous horizontal and vertical halves (including `█` and multi-row strokes)
    are merged into unified polygons so internal edges have zero seams or notches.
    Only 90-degree convex outer corners receive subtle `outer_radius` arcs; concave
    inner corners stay geometrically crisp.
    """
    remaining = set(cells)
    paths: list[str] = []

    while remaining:
        start = min(remaining)
        component = {start}
        stack = [start]
        remaining.remove(start)

        while stack:
            c, sr = stack.pop()
            for neighbor in ((c + 1, sr), (c - 1, sr), (c, sr + 1), (c, sr - 1)):
                if neighbor in remaining:
                    remaining.remove(neighbor)
                    component.add(neighbor)
                    stack.append(neighbor)

        # Build clockwise directed boundary edges in SVG y-down coordinates
        adjacency: dict[tuple[int, int], list[tuple[int, int]]] = {}

        def add_edge(u: tuple[int, int], v: tuple[int, int]) -> None:
            adjacency.setdefault(u, []).append(v)

        for c, sr in component:
            if (c, sr - 1) not in component:
                add_edge((c, sr), (c + 1, sr))
            if (c + 1, sr) not in component:
                add_edge((c + 1, sr), (c + 1, sr + 1))
            if (c, sr + 1) not in component:
                add_edge((c + 1, sr + 1), (c, sr + 1))
            if (c - 1, sr) not in component:
                add_edge((c, sr + 1), (c, sr))

        unused = {u: list(vs) for u, vs in adjacency.items()}
        while any(unused.values()):
            u0 = next(u for u, vs in sorted(unused.items()) if vs)
            v0 = unused[u0].pop(0)
            loop = [u0, v0]
            prev, curr = u0, v0

            while curr != u0:
                dx_in = curr[0] - prev[0]
                dy_in = curr[1] - prev[1]
                candidates = unused[curr]
                if len(candidates) == 1:
                    nxt = candidates.pop(0)
                else:
                    def turn_priority(cand: tuple[int, int]) -> int:
                        dx_o = cand[0] - curr[0]
                        dy_o = cand[1] - curr[1]
                        cross = dx_in * dy_o - dy_in * dx_o
                        dot = dx_in * dx_o + dy_in * dy_o
                        if cross > 0:
                            return 0
                        if dot > 0:
                            return 1
                        return 2

                    candidates.sort(key=turn_priority)
                    nxt = candidates.pop(0)
                loop.append(nxt)
                prev, curr = curr, nxt
            loop.pop()  # remove closing duplicate of u0

            # Collapse collinear vertices
            vertices: list[tuple[int, int]] = []
            count = len(loop)
            for idx in range(count):
                p_prev = loop[(idx - 1) % count]
                p_curr = loop[idx]
                p_next = loop[(idx + 1) % count]
                d1 = (p_curr[0] - p_prev[0], p_curr[1] - p_prev[1])
                d2 = (p_next[0] - p_curr[0], p_next[1] - p_curr[1])
                if d1[0] * d2[1] - d1[1] * d2[0] != 0:
                    vertices.append(p_curr)

            def to_px(vertex: tuple[int, int]) -> tuple[float, float]:
                return (origin_x + vertex[0] * cell_w, origin_y + vertex[1] * sub_h)

            commands: list[str] = []
            v_count = len(vertices)
            for idx in range(v_count):
                v_prev = to_px(vertices[(idx - 1) % v_count])
                v_curr = to_px(vertices[idx])
                v_next = to_px(vertices[(idx + 1) % v_count])

                dx1, dy1 = v_curr[0] - v_prev[0], v_curr[1] - v_prev[1]
                len1 = math.hypot(dx1, dy1)
                ux1, uy1 = dx1 / len1, dy1 / len1

                dx2, dy2 = v_next[0] - v_curr[0], v_next[1] - v_curr[1]
                len2 = math.hypot(dx2, dy2)
                ux2, uy2 = dx2 / len2, dy2 / len2

                cross = ux1 * uy2 - uy1 * ux2
                if cross > 0 and outer_radius > 0:
                    r_eff = min(outer_radius, len1 * 0.45, len2 * 0.45)
                    p_in = (v_curr[0] - ux1 * r_eff, v_curr[1] - uy1 * r_eff)
                    p_out = (v_curr[0] + ux2 * r_eff, v_curr[1] + uy2 * r_eff)
                    prefix = "M" if idx == 0 else "L"
                    commands.append(f"{prefix}{fmt_num(p_in[0])} {fmt_num(p_in[1])}")
                    commands.append(
                        f"A{fmt_num(r_eff)} {fmt_num(r_eff)} 0 0 1 "
                        f"{fmt_num(p_out[0])} {fmt_num(p_out[1])}"
                    )
                else:
                    prefix = "M" if idx == 0 else "L"
                    commands.append(f"{prefix}{fmt_num(v_curr[0])} {fmt_num(v_curr[1])}")

            commands.append("Z")
            paths.append("".join(commands))

    return paths


def render_banner_svg(
    *,
    mark_rows: list[str],
    word_rows: list[str],
    gap_cols: int,
    mark_palette: tuple[str, ...],
    word_palette: tuple[str, ...],
    with_x_glow: bool,
) -> str:
    mark_cols = max(len(row) for row in mark_rows)
    word_cols = max(len(row) for row in word_rows)
    total_cols = mark_cols + gap_cols + word_cols
    word_col_offset = mark_cols + gap_cols

    x_cells = rows_to_subcells(mark_rows, col_offset=0)
    w_cells = rows_to_subcells(word_rows, col_offset=word_col_offset)
    active_subrows = max(sr for _, sr in (x_cells | w_cells)) + 1

    grid_w = total_cols * CELL_WIDTH
    grid_h = active_subrows * SUBROW_HEIGHT
    viewbox_w = int(round(grid_w + 2 * PAD_X))
    viewbox_h = int(round(grid_h + 2 * PAD_Y))

    x_paths = trace_orthogonal_paths(x_cells, PAD_X, PAD_Y, CELL_WIDTH, SUBROW_HEIGHT, CORNER_RADIUS)
    w_paths = trace_orthogonal_paths(w_cells, PAD_X, PAD_Y, CELL_WIDTH, SUBROW_HEIGHT, CORNER_RADIUS)

    defs_lines: list[str] = []
    if with_x_glow:
        # Subtle starlight cyan halo around `X` on dark backgrounds; expanded filter region
        # prevents any bounding-box clipping.
        defs_lines.append(
            '    <filter id="x-glow" x="-45%" y="-45%" width="190%" height="190%" '
            'color-interpolation-filters="sRGB">\n'
            '      <feGaussianBlur in="SourceGraphic" stdDeviation="2.5" result="blur"/>\n'
            '      <feComponentTransfer in="blur" result="softGlow">\n'
            '        <feFuncA type="linear" slope="0.46"/>\n'
            '      </feComponentTransfer>\n'
            '      <feMerge>\n'
            '        <feMergeNode in="softGlow"/>\n'
            '        <feMergeNode in="SourceGraphic"/>\n'
            '      </feMerge>\n'
            '    </filter>'
        )

    def clip_block(clip_id: str, paths: list[str]) -> str:
        inner = "\n".join(f'      <path d="{d}"/>' for d in paths)
        return f'    <clipPath id="{clip_id}">\n{inner}\n    </clipPath>'

    defs_lines.append(clip_block("clip-x", x_paths))
    defs_lines.append(clip_block("clip-word", w_paths))

    def build_gradient_section(
        rows: list[str],
        palette: tuple[str, ...],
        col_offset: int,
        clip_id: str,
        grad_prefix: str,
    ) -> str:
        max_cols = max(len(row) for row in rows)
        local_cells = rows_to_subcells(rows, col_offset=0)
        active_cols = sorted({c for c, _ in local_cells})
        active_col_set = set(active_cols)

        rects: list[str] = []
        y_top = PAD_Y - SEAM_BLEED
        rect_h = grid_h + 2 * SEAM_BLEED

        for col in active_cols:
            nx = 0.0 if max_cols <= 1 else col / (max_cols - 1)
            grad_id = f"{grad_prefix}{col}"

            # 5 evenly spaced vertical OKLab stops match buildGradient2DSpans exactly
            # at top (0%), middle (50%), and bottom (100%) while preserving perceptual
            # OKLab linearity throughout vertical strokes.
            stops_xml: list[str] = []
            for ny in (0.0, 0.25, 0.5, 0.75, 1.0):
                lightness_delta = (0.5 - ny) * 2.0 * VERTICAL_LIGHTNESS_SHIFT
                t = clamp01(X_WEIGHT * nx + Y_WEIGHT * ny)
                color = sample_gradient_oklab_hex(palette, t, lightness_delta)
                stops_xml.append(f'<stop offset="{int(round(ny * 100))}%" stop-color="{color}"/>')

            defs_lines.append(
                f'    <linearGradient id="{grad_id}" x1="0" y1="{fmt_num(PAD_Y)}" '
                f'x2="0" y2="{fmt_num(PAD_Y + grid_h)}" gradientUnits="userSpaceOnUse">'
                + "".join(stops_xml)
                + "</linearGradient>"
            )

            # Bleed rightward under the next column so interior joints stay at exact integer
            # boundaries with zero subpixel anti-aliasing seams; bleed outer-left edges cleanly
            # into the clipPath silhouette.
            x_base = PAD_X + (col_offset + col) * CELL_WIDTH
            left_bleed = 0.0 if (col - 1) in active_col_set else SEAM_BLEED
            rect_x = x_base - left_bleed
            rect_w = CELL_WIDTH + left_bleed + SEAM_BLEED
            rects.append(
                f'      <rect x="{fmt_num(rect_x)}" y="{fmt_num(y_top)}" '
                f'width="{fmt_num(rect_w)}" height="{fmt_num(rect_h)}" fill="url(#{grad_id})"/>'
            )

        return f'    <g clip-path="url(#{clip_id})">\n' + "\n".join(rects) + "\n    </g>"

    x_group = build_gradient_section(mark_rows, mark_palette, 0, "clip-x", "xg")
    if with_x_glow:
        x_group = f'  <g filter="url(#x-glow)">\n{x_group}\n  </g>'
    else:
        x_group = f"  <g>\n{x_group}\n  </g>"

    word_group = build_gradient_section(word_rows, word_palette, word_col_offset, "clip-word", "wg")
    word_group = f"  <g>\n{word_group}\n  </g>"

    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {viewbox_w} {viewbox_h}" '
        f'width="{viewbox_w}" height="{viewbox_h}" role="img" aria-label="xstatusline">\n'
        f"  <title>xstatusline</title>\n"
        f"  <defs>\n"
        + "\n".join(defs_lines)
        + "\n  </defs>\n"
        + x_group
        + "\n"
        + word_group
        + "\n</svg>\n"
    )

    # Sanity-validate well-formed XML before returning
    ET.fromstring(svg)
    return svg


def main() -> None:
    mark_rows, word_rows, gap_cols = load_wordmark_definition()
    dark_mark, dark_word = load_dark_palettes()

    ASSETS_DIR.mkdir(parents=True, exist_ok=True)

    dark_svg = render_banner_svg(
        mark_rows=mark_rows,
        word_rows=word_rows,
        gap_cols=gap_cols,
        mark_palette=dark_mark,
        word_palette=dark_word,
        with_x_glow=True,
    )
    light_svg = render_banner_svg(
        mark_rows=mark_rows,
        word_rows=word_rows,
        gap_cols=gap_cols,
        mark_palette=LIGHT_MARK_PALETTE,
        word_palette=LIGHT_WORD_PALETTE,
        with_x_glow=False,
    )

    dark_path = ASSETS_DIR / "banner-dark.svg"
    light_path = ASSETS_DIR / "banner-light.svg"
    dark_path.write_text(dark_svg, encoding="utf-8")
    light_path.write_text(light_svg, encoding="utf-8")

    print(f"Generated {dark_path.relative_to(REPO_ROOT)} ({len(dark_svg):,} bytes)")
    print(f"Generated {light_path.relative_to(REPO_ROOT)} ({len(light_svg):,} bytes)")


if __name__ == "__main__":
    main()
