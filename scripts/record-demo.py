#!/usr/bin/env python3
"""
Reproducible high-fidelity TUI demo recorder for xstatusline (xsl).

Drives the real compiled `dist/cli.js tui` inside an isolated private sandbox
(created via `tempfile.mkdtemp`) via a real 102x32 PTY, parses full VT100/ANSI
truecolor output into a cell-accurate screen buffer, renders crisp macOS
dark terminal frames in Playwright Chromium with MesloLGS NF + geometric
Powerline/box-drawing/half-block SVGs + bottom-right Keycap HUD, and
encodes an optimized 2-pass palette GIF via ffmpeg.

Prerequisites:
  - Environment: POSIX PTY (`pty`, `fcntl`, `termios`; calibrated for macOS)
  - Runtimes: Python 3.9+ and Node.js >=20 with compiled `dist/cli.js` (`pnpm build`)
  - Python packages: `Pillow` (`PIL`), `playwright` (with Chromium via
    `playwright install chromium`), and optional `wcwidth`
  - System tools: `ffmpeg` on `PATH` (falls back to `/opt/homebrew/bin/ffmpeg`)
  - Fonts (for pixel-calibrated macOS chrome): `MesloLGS NF`, `Menlo`,
    `Apple Color Emoji`, and `SF Pro Text`
"""

from __future__ import annotations

import argparse
import codecs
import dataclasses
import fcntl
import html
import json
import os
import pty
import select
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unicodedata
from pathlib import Path
from typing import Callable, Optional

try:
    import wcwidth as _wcwidth_mod
except ImportError:  # pragma: no cover - fallback implemented below
    _wcwidth_mod = None

from PIL import Image
from playwright.sync_api import sync_playwright

# ---------------------------------------------------------------------------
# Constants & Geometry
# ---------------------------------------------------------------------------

REPO_ROOT = Path(__file__).resolve().parent.parent
CLI_ENTRY = REPO_ROOT / "dist" / "cli.js"
DEFAULT_OUTPUT = REPO_ROOT / "assets" / "demo.gif"

TERM_COLS = 102
TERM_ROWS = 32

# Integer pixel cell grid -> 102 * 9 = 918px terminal width; window 942px;
# outer studio canvas 976px (target 920-980px), zero sub-pixel seam drift.
CELL_W = 9
CELL_H = 19
FONT_SIZE = 14.2

DEFAULT_FG = "#cdd6f4"
DEFAULT_BG = "#11111b"
CHROME_BG = "#181825"
STAGE_BG = "#0d1117"

# Catppuccin Mocha calibrated 16-color ANSI palette
ANSI_16 = [
    "#11111b",  # 0 black (Crust - crisp contrast on teal/bright pill bg)
    "#f38ba8",  # 1 red
    "#a6e3a1",  # 2 green
    "#f9e2af",  # 3 yellow
    "#89b4fa",  # 4 blue
    "#cba6f7",  # 5 magenta
    "#89dceb",  # 6 cyan
    "#cdd6f4",  # 7 white
    "#585b70",  # 8 bright black
    "#f38ba8",  # 9 bright red
    "#a6e3a1",  # 10 bright green
    "#f9e2af",  # 11 bright yellow
    "#89b4fa",  # 12 bright blue
    "#f5c2e7",  # 13 bright magenta
    "#94e2d5",  # 14 bright cyan
    "#ffffff",  # 15 bright white
]

# BMP characters with Emoji_Presentation=Yes that string-width measures as 2 cols
_BMP_WIDE_EMOJI = {
    0x231A, 0x231B, 0x23E9, 0x23EA, 0x23EB, 0x23EC, 0x23F0, 0x23F3,
    0x25FD, 0x25FE, 0x2614, 0x2615, 0x2648, 0x2649, 0x264A, 0x264B,
    0x264C, 0x264D, 0x264E, 0x264F, 0x2650, 0x2651, 0x2652, 0x2653,
    0x267F, 0x2693, 0x26A1, 0x26AA, 0x26AB, 0x26BD, 0x26BE, 0x26C4,
    0x26C5, 0x26CE, 0x26D4, 0x26EA, 0x26F2, 0x26F3, 0x26F5, 0x26FA,
    0x26FD, 0x2705, 0x270A, 0x270B, 0x2728, 0x274C, 0x274E, 0x2753,
    0x2754, 0x2755, 0x2757, 0x2795, 0x2796, 0x2797, 0x27B0, 0x27BF,
    0x2B1B, 0x2B1C, 0x2B50, 0x2B55,
}


def xterm_256_color(idx: int) -> str:
    """Convert xterm 256-color index (0-255) to #rrggbb."""
    if idx < 0:
        return DEFAULT_FG
    if idx < 16:
        return ANSI_16[idx]
    if idx < 232:
        n = idx - 16
        r = n // 36
        g = (n % 36) // 6
        b = n % 6
        levels = (0, 95, 135, 175, 215, 255)
        return f"#{levels[r]:02x}{levels[g]:02x}{levels[b]:02x}"
    gray = 8 + (idx - 232) * 10
    gray = max(0, min(255, gray))
    return f"#{gray:02x}{gray:02x}{gray:02x}"


def char_display_width(ch: str) -> int:
    """Match Node `string-width` cell width for ASCII, Nerd Font PUA, CJK, and Emoji."""
    cp = ord(ch)
    if cp < 0x20 or (0x7F <= cp < 0xA0):
        return 0
    # Private Use Area (Nerd Font / Powerline glyphs): strictly 1 col
    if (0xE000 <= cp <= 0xF8FF) or (0xF0000 <= cp <= 0xFFFFD) or (0x100000 <= cp <= 0x10FFFD):
        return 1
    if cp in (0xFE0E, 0xFE0F, 0x200D):
        return 0
    cat = unicodedata.category(ch)
    if cat in ("Mn", "Me", "Cf"):
        return 0
    if _wcwidth_mod is not None:
        w = _wcwidth_mod.wcwidth(ch)
        if w >= 0:
            return w
    if cp in _BMP_WIDE_EMOJI:
        return 2
    if 0x1F000 <= cp <= 0x1FAFF:
        return 2
    if unicodedata.east_asian_width(ch) in ("W", "F"):
        return 2
    return 1


# ---------------------------------------------------------------------------
# VT100 / ANSI Truecolor Screen Buffer
# ---------------------------------------------------------------------------


@dataclasses.dataclass
class CellStyle:
    fg: Optional[str] = None
    bg: Optional[str] = None
    bold: bool = False
    dim: bool = False
    italic: bool = False
    underline: bool = False
    inverse: bool = False

    def copy(self) -> "CellStyle":
        return CellStyle(
            fg=self.fg,
            bg=self.bg,
            bold=self.bold,
            dim=self.dim,
            italic=self.italic,
            underline=self.underline,
            inverse=self.inverse,
        )


@dataclasses.dataclass
class Cell:
    ch: str = " "
    width: int = 1  # 1 = normal, 2 = leading wide, 0 = trailing continuation
    style: CellStyle = dataclasses.field(default_factory=CellStyle)


class VT100Screen:
    """Streaming VT100/ANSI screen emulator supporting Ink 5 CSI, SGR 24-bit, OSC 8, and wide chars."""

    def __init__(self, cols: int, rows: int) -> None:
        self.cols = cols
        self.rows = rows
        self.grid: list[list[Cell]] = [self._blank_row() for _ in range(rows)]
        self.row = 0
        self.col = 0
        self.saved_cursor = (0, 0)
        self.style = CellStyle()
        self._last_written: Optional[tuple[int, int]] = None

        # Incremental UTF-8 + escape sequence parser state
        self._decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self._state = "TEXT"  # TEXT | ESC | CSI | OSC | OSC_ESC | CHARSET
        self._buf = ""

    def _blank_row(self) -> list[Cell]:
        return [Cell() for _ in range(self.cols)]

    def snapshot(self) -> list[list[Cell]]:
        return [
            [Cell(ch=c.ch, width=c.width, style=c.style.copy()) for c in row]
            for row in self.grid
        ]

    def plain_lines(self) -> list[str]:
        lines: list[str] = []
        for row in self.grid:
            parts = [c.ch for c in row if c.width != 0]
            lines.append("".join(parts).rstrip())
        return lines

    def plain_text(self) -> str:
        return "\n".join(self.plain_lines())

    def feed_bytes(self, data: bytes) -> None:
        text = self._decoder.decode(data, final=False)
        if text:
            self.feed(text)

    def feed(self, text: str) -> None:
        for ch in text:
            if self._state == "TEXT":
                if ch == "\x1b":
                    self._state = "ESC"
                    self._buf = ""
                elif ch == "\r":
                    self.col = 0
                    self._last_written = None
                elif ch == "\n":
                    self._linefeed()
                    self._last_written = None
                elif ch == "\b":
                    if self.col > 0:
                        self.col -= 1
                    self._last_written = None
                elif ch == "\t":
                    self.col = min(self.cols - 1, ((self.col // 8) + 1) * 8)
                    self._last_written = None
                elif ch == "\x07":
                    pass  # BEL
                elif ord(ch) >= 0x20:
                    self._put_char(ch)
            elif self._state == "ESC":
                if ch == "[":
                    self._state = "CSI"
                    self._buf = ""
                elif ch == "]":
                    self._state = "OSC"
                    self._buf = ""
                elif ch in ("(", ")", "*", "+"):
                    self._state = "CHARSET"
                elif ch == "7":
                    self.saved_cursor = (self.row, self.col)
                    self._state = "TEXT"
                elif ch == "8":
                    self.row, self.col = self.saved_cursor
                    self._state = "TEXT"
                elif ch == "c":  # RIS reset
                    self.grid = [self._blank_row() for _ in range(self.rows)]
                    self.row = 0
                    self.col = 0
                    self.style = CellStyle()
                    self._state = "TEXT"
                else:
                    self._state = "TEXT"
            elif self._state == "CHARSET":
                self._state = "TEXT"
            elif self._state == "CSI":
                if "@" <= ch <= "~":
                    self._handle_csi(self._buf, ch)
                    self._state = "TEXT"
                    self._buf = ""
                else:
                    self._buf += ch
            elif self._state == "OSC":
                if ch == "\x07":
                    self._state = "TEXT"
                    self._buf = ""
                elif ch == "\x1b":
                    self._state = "OSC_ESC"
                else:
                    self._buf += ch
            elif self._state == "OSC_ESC":
                if ch == "\\":
                    self._state = "TEXT"
                    self._buf = ""
                else:
                    self._state = "OSC"

    def _linefeed(self) -> None:
        if self.row < self.rows - 1:
            self.row += 1
        else:
            self.grid.pop(0)
            self.grid.append(self._blank_row())

    def _clear_cell(self, r: int, c: int) -> None:
        if not (0 <= r < self.rows and 0 <= c < self.cols):
            return
        existing = self.grid[r][c]
        if existing.width == 0 and c > 0:
            self.grid[r][c - 1] = Cell()
        elif existing.width == 2 and c + 1 < self.cols:
            self.grid[r][c + 1] = Cell()
        self.grid[r][c] = Cell()

    def _put_char(self, ch: str) -> None:
        w = char_display_width(ch)
        if w == 0:
            # Attach zero-width combining marks / variation selectors to previous glyph
            if self._last_written is not None:
                lr, lc = self._last_written
                prev = self.grid[lr][lc]
                if prev.width > 0:
                    prev.ch += ch
                    # Upgrade emoji + FE0F from 1 to 2 cols if needed
                    if ch == "\uFE0F" and prev.width == 1 and lc + 1 < self.cols:
                        prev.width = 2
                        self._clear_cell(lr, lc + 1)
                        self.grid[lr][lc + 1] = Cell(ch="", width=0, style=prev.style.copy())
                        if self.col == lc + 1:
                            self.col = min(self.cols, lc + 2)
            return

        if self.col + w > self.cols:
            self.col = 0
            self._linefeed()

        r, c = self.row, self.col
        self._clear_cell(r, c)
        if w == 2 and c + 1 < self.cols:
            self._clear_cell(r, c + 1)

        st = self.style.copy()
        self.grid[r][c] = Cell(ch=ch, width=w, style=st)
        if w == 2 and c + 1 < self.cols:
            self.grid[r][c + 1] = Cell(ch="", width=0, style=st.copy())

        self._last_written = (r, c)
        self.col += w

    def _handle_csi(self, params_str: str, final: str) -> None:
        self._last_written = None
        if params_str.startswith("?"):
            # DEC private modes (?25l/?25h/?1049h/?2004h etc.)
            if params_str == "?1049" and final == "h":
                self.grid = [self._blank_row() for _ in range(self.rows)]
                self.row = 0
                self.col = 0
            return

        if final == "m":
            self._handle_sgr(params_str)
            return

        def parse_ints(default: int = 1) -> list[int]:
            if not params_str:
                return [default]
            out: list[int] = []
            for p in params_str.split(";"):
                if p.isdigit():
                    out.append(int(p))
                else:
                    out.append(default)
            return out

        if final == "A":  # CUU
            n = max(1, parse_ints(1)[0])
            self.row = max(0, self.row - n)
        elif final == "B":  # CUD
            n = max(1, parse_ints(1)[0])
            self.row = min(self.rows - 1, self.row + n)
        elif final == "C":  # CUF
            n = max(1, parse_ints(1)[0])
            self.col = min(self.cols - 1, self.col + n)
        elif final == "D":  # CUB
            n = max(1, parse_ints(1)[0])
            self.col = max(0, self.col - n)
        elif final == "E":  # CNL
            n = max(1, parse_ints(1)[0])
            self.row = min(self.rows - 1, self.row + n)
            self.col = 0
        elif final == "F":  # CPL
            n = max(1, parse_ints(1)[0])
            self.row = max(0, self.row - n)
            self.col = 0
        elif final == "G":  # CHA (1-indexed col)
            n = max(1, parse_ints(1)[0])
            self.col = max(0, min(self.cols - 1, n - 1))
        elif final in ("H", "f"):  # CUP (1-indexed row;col)
            parts = params_str.split(";") if params_str else []
            r = int(parts[0]) if len(parts) >= 1 and parts[0].isdigit() else 1
            c = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else 1
            self.row = max(0, min(self.rows - 1, r - 1))
            self.col = max(0, min(self.cols - 1, c - 1))
        elif final == "J":  # ED
            mode = parse_ints(0)[0]
            if mode == 0:
                for c in range(self.col, self.cols):
                    self.grid[self.row][c] = Cell()
                for r in range(self.row + 1, self.rows):
                    self.grid[r] = self._blank_row()
            elif mode == 1:
                for r in range(0, self.row):
                    self.grid[r] = self._blank_row()
                for c in range(0, min(self.col + 1, self.cols)):
                    self.grid[self.row][c] = Cell()
            elif mode in (2, 3):
                self.grid = [self._blank_row() for _ in range(self.rows)]
        elif final == "K":  # EL
            mode = parse_ints(0)[0]
            if mode == 0:
                for c in range(self.col, self.cols):
                    self.grid[self.row][c] = Cell()
            elif mode == 1:
                for c in range(0, min(self.col + 1, self.cols)):
                    self.grid[self.row][c] = Cell()
            elif mode == 2:
                self.grid[self.row] = self._blank_row()
        elif final == "s":
            self.saved_cursor = (self.row, self.col)
        elif final == "u":
            self.row, self.col = self.saved_cursor

    def _handle_sgr(self, params_str: str) -> None:
        if not params_str:
            self.style = CellStyle()
            return

        # Support both semicolon-separated (38;2;r;g;b) and colon sub-parameters (38:2::r:g:b)
        raw_tokens = params_str.split(";")
        codes: list[int] = []
        for tok in raw_tokens:
            if ":" in tok:
                sub = tok.split(":")
                if sub[0] in ("38", "48") and len(sub) >= 2:
                    if sub[1] == "2" and len(sub) >= 5:
                        r, g, b = sub[-3], sub[-2], sub[-1]
                        if r.isdigit() and g.isdigit() and b.isdigit():
                            codes.extend([int(sub[0]), 2, int(r), int(g), int(b)])
                            continue
                    elif sub[1] == "5" and len(sub) >= 3 and sub[2].isdigit():
                        codes.extend([int(sub[0]), 5, int(sub[2])])
                        continue
            codes.append(int(tok) if tok.isdigit() else 0)

        i = 0
        n = len(codes)
        while i < n:
            code = codes[i]
            if code == 0:
                self.style = CellStyle()
            elif code == 1:
                self.style.bold = True
            elif code == 2:
                self.style.dim = True
            elif code == 3:
                self.style.italic = True
            elif code == 4:
                self.style.underline = True
            elif code == 7:
                self.style.inverse = True
            elif code == 22:
                self.style.bold = False
                self.style.dim = False
            elif code == 23:
                self.style.italic = False
            elif code == 24:
                self.style.underline = False
            elif code == 27:
                self.style.inverse = False
            elif 30 <= code <= 37:
                self.style.fg = ANSI_16[code - 30]
            elif code == 39:
                self.style.fg = None
            elif 40 <= code <= 47:
                self.style.bg = ANSI_16[code - 40]
            elif code == 49:
                self.style.bg = None
            elif 90 <= code <= 97:
                self.style.fg = ANSI_16[code - 90 + 8]
            elif 100 <= code <= 107:
                self.style.bg = ANSI_16[code - 100 + 8]
            elif code in (38, 48):
                is_fg = code == 38
                if i + 1 < n and codes[i + 1] == 5 and i + 2 < n:
                    color = xterm_256_color(codes[i + 2])
                    if is_fg:
                        self.style.fg = color
                    else:
                        self.style.bg = color
                    i += 2
                elif i + 1 < n and codes[i + 1] == 2 and i + 4 < n:
                    r = max(0, min(255, codes[i + 2]))
                    g = max(0, min(255, codes[i + 3]))
                    b = max(0, min(255, codes[i + 4]))
                    color = f"#{r:02x}{g:02x}{b:02x}"
                    if is_fg:
                        self.style.fg = color
                    else:
                        self.style.bg = color
                    i += 4
            i += 1


# ---------------------------------------------------------------------------
# Isolated Sandbox Setup
# ---------------------------------------------------------------------------


def setup_sandbox(sandbox_root: Path) -> tuple[Path, Path, Path]:
    """Populate an isolated private sandbox (from `tempfile.mkdtemp`) with mock binaries & host configs."""
    sandbox_root.mkdir(mode=0o700, parents=True, exist_ok=True)

    mock_home = sandbox_root
    mock_bin = sandbox_root / ".mock-bin"
    mock_bin.mkdir(parents=True, exist_ok=True)
    config_path = mock_home / ".config" / "xstatusline" / "settings.json"
    config_path.parent.mkdir(parents=True, exist_ok=True)

    # Tiny executable shims so `detectAllHarnesses` finds all 4 binaries & versions
    mock_binaries = {
        "claude": "claude 2.1.334",
        "agy": "agy 1.5.21",
        "grok": "grok 2.0.7",
        "codex": "codex-cli 0.175.0",
    }
    for name, version_line in mock_binaries.items():
        script = mock_bin / name
        script.write_text(f"#!/bin/sh\necho '{version_line}'\n", encoding="utf-8")
        script.chmod(script.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    # Valid minimal host configs -> MainMenu displays `Detected 4/4 · Installed 4/4`
    claude_cfg = mock_home / ".claude" / "settings.json"
    claude_cfg.parent.mkdir(parents=True, exist_ok=True)
    claude_cfg.write_text(
        json.dumps(
            {
                "statusLine": {
                    "type": "command",
                    "command": "xstatusline --harness claude",
                    "padding": 0,
                }
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    agy_cfg = mock_home / ".gemini" / "antigravity-cli" / "settings.json"
    agy_cfg.parent.mkdir(parents=True, exist_ok=True)
    agy_cfg.write_text(
        json.dumps(
            {
                "statusLine": {
                    "type": "command",
                    "command": "xstatusline --harness agy",
                    "padding": 0,
                    "enabled": True,
                    "stack_with_default": False,
                }
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    grok_cfg = mock_home / ".grok" / "config.toml"
    grok_cfg.parent.mkdir(parents=True, exist_ok=True)
    grok_cfg.write_text(
        '[ui.status_line]\n'
        'type = "command"\n'
        'command = "xstatusline --harness grok"\n'
        'padding = 0\n'
        'refresh_interval = 300\n',
        encoding="utf-8",
    )

    codex_cfg = mock_home / ".codex" / "config.toml"
    codex_cfg.parent.mkdir(parents=True, exist_ok=True)
    codex_cfg.write_text(
        '[features]\n'
        'tui_extensions_statusline = true\n\n'
        '[mcp_servers.xstatusline]\n'
        'command = "xstatusline"\n'
        'args = ["mcp", "--harness", "codex"]\n\n'
        '[tui]\n'
        'status_line_provider = { server = "xstatusline", tool = "statusline" }\n',
        encoding="utf-8",
    )

    return mock_home, mock_bin, config_path


# ---------------------------------------------------------------------------
# PTY Driver & Storyboard Capture
# ---------------------------------------------------------------------------


@dataclasses.dataclass
class KeyHud:
    key: str
    label: str
    accent: str = "aurora"  # aurora | amber | success
    visible: bool = True


@dataclasses.dataclass
class CapturedFrame:
    name: str
    stage: Optional[int]  # 1..6 for primary representative keyframes
    duration_ms: int
    grid: list[list[Cell]]
    hud: Optional[KeyHud]
    override_scope: bool = False


class PtyTuiDriver:
    """Drives `node dist/cli.js tui` inside a real 102x32 PTY with deterministic waits."""

    def __init__(self, mock_home: Path, mock_bin: Path, config_path: Path) -> None:
        self.mock_home = mock_home
        self.mock_bin = mock_bin
        self.config_path = config_path
        self.screen = VT100Screen(TERM_COLS, TERM_ROWS)
        self.master_fd: Optional[int] = None
        self.proc: Optional[subprocess.Popen[bytes]] = None

    def start(self) -> None:
        node_bin = shutil.which("node")
        if not node_bin:
            raise RuntimeError("node executable not found in PATH")
        if not CLI_ENTRY.exists():
            raise RuntimeError(f"Compiled CLI not found at {CLI_ENTRY}")

        master_fd, slave_fd = pty.openpty()
        # Set exact terminal window size: 32 rows x 102 cols
        winsize = struct.pack("HHHH", TERM_ROWS, TERM_COLS, 0, 0)
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, winsize)
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, winsize)

        node_dir = str(Path(node_bin).parent)
        clean_path = f"{self.mock_bin}:{node_dir}:/usr/bin:/bin"
        env = {
            "HOME": str(self.mock_home),
            "USER": "demo",
            "LOGNAME": "demo",
            "PATH": clean_path,
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
            "FORCE_COLOR": "3",
            "LANG": "en_US.UTF-8",
            "LC_ALL": "en_US.UTF-8",
            "COLUMNS": str(TERM_COLS),
            "LINES": str(TERM_ROWS),
        }

        cmd = [
            node_bin,
            str(CLI_ENTRY),
            "tui",
            "--home",
            str(self.mock_home),
            "--config",
            str(self.config_path),
        ]

        self.proc = subprocess.Popen(
            cmd,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            cwd=str(self.mock_home),
            env=env,
            preexec_fn=os.setsid,
            close_fds=True,
        )
        os.close(slave_fd)
        self.master_fd = master_fd

    def _drain_once(self, timeout_s: float) -> bool:
        assert self.master_fd is not None
        rlist, _, _ = select.select([self.master_fd], [], [], timeout_s)
        if not rlist:
            return False
        try:
            chunk = os.read(self.master_fd, 65536)
        except OSError:
            return False
        if not chunk:
            return False
        self.screen.feed_bytes(chunk)
        return True

    def wait_until(
        self,
        predicate: Callable[[str], bool],
        timeout_s: float = 8.0,
        quiet_ms: int = 180,
        description: str = "",
    ) -> str:
        """Read PTY output until `predicate(plain_text)` holds AND screen stays quiet."""
        deadline = time.monotonic() + timeout_s
        matched_since: Optional[float] = None
        last_activity = time.monotonic()

        while time.monotonic() < deadline:
            got_data = self._drain_once(0.025)
            now = time.monotonic()
            if got_data:
                last_activity = now
                matched_since = None
            text = self.screen.plain_text()
            if predicate(text):
                if matched_since is None:
                    matched_since = now
                if (now - last_activity) * 1000 >= quiet_ms and (now - matched_since) * 1000 >= quiet_ms:
                    return text
            else:
                matched_since = None

        text = self.screen.plain_text()
        raise TimeoutError(
            f"Timed out waiting for [{description}]. Current screen:\n{text}"
        )

    def wait_change_and_settle(
        self,
        before_text: str,
        timeout_s: float = 4.0,
        quiet_ms: int = 160,
        description: str = "",
    ) -> str:
        return self.wait_until(
            lambda t: t != before_text,
            timeout_s=timeout_s,
            quiet_ms=quiet_ms,
            description=description,
        )

    def send(self, payload: str) -> None:
        assert self.master_fd is not None
        os.write(self.master_fd, payload.encode("utf-8"))

    def close(self) -> None:
        if self.proc is not None:
            try:
                if self.master_fd is not None:
                    # Clean exit via Ctrl+C
                    try:
                        os.write(self.master_fd, b"\x03")
                    except OSError:
                        pass
                self.proc.wait(timeout=1.5)
            except Exception:
                try:
                    os.killpg(os.getpgid(self.proc.pid), signal.SIGTERM)
                    self.proc.wait(timeout=1.5)
                except Exception:
                    try:
                        os.killpg(os.getpgid(self.proc.pid), signal.SIGKILL)
                    except Exception:
                        pass
            self.proc = None
        if self.master_fd is not None:
            try:
                os.close(self.master_fd)
            except OSError:
                pass
            self.master_fd = None


def capture_storyboard(
    mock_home: Path, mock_bin: Path, config_path: Path, verbose: bool = False
) -> list[CapturedFrame]:
    """Run the 6-stage ~20s panoramic TUI storyboard against the real CLI."""
    driver = PtyTuiDriver(mock_home, mock_bin, config_path)
    frames: list[CapturedFrame] = []

    def snap(
        name: str,
        duration_ms: int,
        hud: Optional[KeyHud] = None,
        stage: Optional[int] = None,
        override_scope: bool = False,
    ) -> None:
        grid = driver.screen.snapshot()
        frames.append(
            CapturedFrame(
                name=name,
                stage=stage,
                duration_ms=duration_ms,
                grid=grid,
                hud=hud,
                override_scope=override_scope,
            )
        )
        if verbose:
            print(f"\n=== Frame {len(frames):02d}: {name} ({duration_ms}ms) ===")
            print(driver.screen.plain_text())

    KEY_DOWN = "\x1b[B"
    KEY_RIGHT = "\x1b[C"
    KEY_ENTER = "\r"
    KEY_ESC = "\x1b"
    KEY_CTRL_S = "\x13"

    driver.start()
    try:
        # ------------------------------------------------------------------
        # Stage 1: Opening Hero (~2.4s)
        # ------------------------------------------------------------------
        driver.wait_until(
            lambda t: (
                "Detected 4/4" in t
                and "Main Menu" in t
                and "Claude Opus" in t
                and "STATUSLINE" not in t  # 3-row half-block wordmark, not compact 1-row
            ),
            timeout_s=10.0,
            quiet_ms=250,
            description="Stage 1 initial Hero + Detected 4/4 + Claude preview",
        )
        snap("01_hero_intro", 1200, KeyHud("xsl", "Statusline Studio"), stage=1)
        snap("02_hero_idle", 1200, None)

        # ------------------------------------------------------------------
        # Stage 2: Multi-Harness Live Preview & Compare Mode (~4.2s)
        # ------------------------------------------------------------------
        driver.send("2")
        driver.wait_until(
            lambda t: "[2:AGY]*" in t and "Gemini" in t,
            quiet_ms=180,
            description="Stage 2 AGY preview",
        )
        snap("03_preview_agy", 800, KeyHud("2", "AGY Preview"))

        driver.send("3")
        driver.wait_until(
            lambda t: "[3:Grok]*" in t and "Grok 4.7" in t,
            quiet_ms=180,
            description="Stage 2 Grok preview",
        )
        snap("04_preview_grok", 800, KeyHud("3", "Grok Preview"))

        # Enter Edit Lines before opening 4-Harness Compare Mode so all 4 harnesses
        # (Claude / AGY / Grok / Codex) + Compare header + brand bar fit 100% unclipped in 32 rows.
        driver.send(KEY_ENTER)
        driver.wait_until(
            lambda t: "Edit Lines (" in t and "Line 1" in t,
            quiet_ms=180,
            description="Stage 2/3 LineSelector",
        )
        snap("05_line_selector", 450, KeyHud("Enter", "Edit Lines"))

        driver.send("v")
        driver.wait_until(
            lambda t: (
                "Compare Mode" in t
                and "CC  │" in t
                and "AGY │" in t
                and "GK  │" in t
                and "CDX │" in t
                and "GPT-" in t
            ),
            quiet_ms=220,
            description="Stage 2 Compare Mode all 4 harnesses",
        )
        snap("06_compare_all", 1850, KeyHud("v", "Compare All"), stage=2)

        driver.send("v")
        driver.wait_until(
            lambda t: "Compare Mode" not in t and "[3:Grok]*" in t and "Edit Lines (" in t,
            quiet_ms=180,
            description="Stage 2 return to Single preview",
        )
        snap("07_single_return", 500, KeyHud("v", "Single View"))

        # ------------------------------------------------------------------
        # Stage 3: Edit Lines & Searchable WidgetPicker (~4.6s)
        # ------------------------------------------------------------------
        driver.send(KEY_ENTER)
        driver.wait_until(
            lambda t: "Edit Lines › Line 1" in t and "context-bar" in t,
            quiet_ms=180,
            description="Stage 3 Line 1 ItemsEditor",
        )
        snap("08_items_editor", 550, KeyHud("Enter", "Line 1 Widgets"))

        driver.send("a")
        driver.wait_until(
            lambda t: "Add Widget to Line 1" in t and "Filter:" in t,
            quiet_ms=180,
            description="Stage 3 WidgetPicker open",
        )
        snap("09_widget_picker_open", 450, KeyHud("a", "Add Widget"))

        typed = ""
        for idx, ch in enumerate("speed"):
            typed += ch
            driver.send(ch)
            driver.wait_until(
                lambda t, expected=f"Filter: {typed}_": expected in " ".join(t.split()),
                quiet_ms=110,
                description=f"Stage 3 filter '{typed}'",
            )
            is_last = idx == len("speed") - 1
            if is_last:
                driver.wait_until(
                    lambda t: "token-speed" in t and "Filter: speed_" in " ".join(t.split()),
                    quiet_ms=140,
                    description="Stage 3 token-speed filtered",
                )
                snap("10_picker_filter_speed", 780, KeyHud("speed", "Search Widgets"), stage=3)
            else:
                snap(f"10_picker_type_{typed}", 130, KeyHud(typed, "Search Widgets"))

        driver.send(KEY_ENTER)
        driver.wait_until(
            lambda t: (
                "Edit Lines › Line 1" in t
                and "token-speed" in t
                and "◉ unsaved" in t
                and "tok/s" in t
            ),
            quiet_ms=200,
            description="Stage 3 token-speed inserted + live preview + unsaved",
        )
        snap("11_widget_added", 1450, KeyHud("Enter", "Add token-speed"))

        driver.send(KEY_ESC)
        driver.wait_until(
            lambda t: "Edit Lines (" in t and "token-speed" in t,
            quiet_ms=150,
            description="Stage 3 back to LineSelector",
        )
        snap("12_back_lines", 300, KeyHud("Esc", "Back"))

        driver.send(KEY_ESC)
        driver.wait_until(
            lambda t: "Main Menu" in t and "◉ unsaved" in t,
            quiet_ms=160,
            description="Stage 3 back to MainMenu",
        )
        snap("13_back_main", 300, KeyHud("Esc", "Main Menu"))

        # ------------------------------------------------------------------
        # Stage 4: Powerline & Themes Live Switching (~4.0s)
        # MainMenu remounted with selectedIndex = 0 (Edit Lines) -> ↓ x2 = Powerline & Themes
        # ------------------------------------------------------------------
        driver.send(KEY_DOWN)
        driver.wait_until(
            lambda t: "❯ 🎨 Edit Colors" in t,
            quiet_ms=110,
            description="Stage 4 cursor -> Edit Colors",
        )
        snap("14_nav_colors", 140, KeyHud("↓", "Navigate"))

        driver.send(KEY_DOWN)
        driver.wait_until(
            lambda t: "❯ ⚡ Powerline & Themes" in t,
            quiet_ms=120,
            description="Stage 4 cursor -> Powerline & Themes",
        )
        snap("15_nav_powerline", 260, KeyHud("↓", "Powerline & Themes"))

        driver.send(KEY_ENTER)
        driver.wait_until(
            lambda t: "Theme Preset" in t and "Catppuccin Mocha" in t,
            quiet_ms=180,
            description="Stage 4 PowerlineSetup open",
        )
        snap("16_powerline_open", 400, KeyHud("Enter", "Powerline & Themes"))

        driver.send(KEY_DOWN)
        driver.wait_until(
            lambda t: "❯ Theme Preset" in t,
            quiet_ms=120,
            description="Stage 4 select Theme Preset",
        )
        snap("17_powerline_theme_row", 280, KeyHud("↓", "Theme Preset"))

        driver.send(KEY_RIGHT)
        driver.wait_until(
            lambda t: "Tokyo Night" in t,
            quiet_ms=180,
            description="Stage 4 Theme -> Tokyo Night",
        )
        snap("18_theme_tokyo_night", 800, KeyHud("→", "Theme: Tokyo Night"))

        driver.send(KEY_RIGHT)
        driver.wait_until(
            lambda t: "Nord" in t,
            quiet_ms=180,
            description="Stage 4 Theme -> Nord",
        )
        snap("19_theme_nord", 800, KeyHud("→", "Theme: Nord"))

        driver.send(KEY_DOWN)
        driver.wait_until(
            lambda t: "❯ Separator Style" in t,
            quiet_ms=120,
            description="Stage 4 select Separator Style",
        )
        snap("20_sep_row", 260, KeyHud("↓", "Separator Style"))

        driver.send(KEY_RIGHT)
        driver.wait_until(
            lambda t: "round (" in t and "\uE0B6" in t and "\uE0B4" in t,
            quiet_ms=200,
            description="Stage 4 Separator Style -> round pills",
        )
        snap("21_round_pills", 820, KeyHud("→", "Round Pills"), stage=4)

        driver.send(KEY_ESC)
        driver.wait_until(
            lambda t: "Main Menu" in t and "Nord" in t,
            quiet_ms=160,
            description="Stage 4 back to MainMenu",
        )
        snap("22_back_main_after_pl", 240, KeyHud("Esc", "Main Menu"))

        # ------------------------------------------------------------------
        # Stage 5: Harness Overrides Solar Amber Scope (~3.0s)
        # MainMenu remounted with selectedIndex = 0 -> ↓ x5 = Harness Overrides
        # ------------------------------------------------------------------
        nav_targets = [
            ("❯ 🎨 Edit Colors", "23_nav_1", 90),
            ("❯ ⚡ Powerline & Themes", "23_nav_2", 90),
            ("❯ 💻 Terminal Options", "23_nav_3", 90),
            ("❯ 🔧 Global Overrides", "23_nav_4", 90),
            ("❯ 🔀 Harness Overrides", "23_nav_5", 240),
        ]
        for target_substr, fname, dur in nav_targets:
            driver.send(KEY_DOWN)
            driver.wait_until(
                lambda t, s=target_substr: s in t,
                quiet_ms=95,
                description=f"Stage 5 nav -> {target_substr}",
            )
            hud_label = "Harness Overrides" if "Harness Overrides" in target_substr else "Navigate"
            snap(fname, dur, KeyHud("↓", hud_label))

        driver.send(KEY_ENTER)
        driver.wait_until(
            lambda t: "Select a harness to edit dedicated overrides" in t and "Antigravity CLI (agy)" in t,
            quiet_ms=180,
            description="Stage 5 HarnessOverridesMenu open",
        )
        snap("24_overrides_menu", 400, KeyHud("Enter", "Harness Overrides"))

        driver.send(KEY_DOWN)
        driver.wait_until(
            lambda t: "❯ ✦  Antigravity CLI (agy)" in t or "❯ ✦ Antigravity CLI (agy)" in t,
            quiet_ms=120,
            description="Stage 5 select AGY",
        )
        snap("25_overrides_agy_sel", 300, KeyHud("↓", "Select AGY"))

        driver.send(KEY_ENTER)
        driver.wait_until(
            lambda t: "AGY Override" in t and "Return to Global Scope" in t and "Gemini" in t,
            quiet_ms=220,
            description="Stage 5 Solar Amber AGY Override scope",
        )
        snap(
            "26_agy_override_amber",
            1350,
            KeyHud("Enter", "AGY Override", accent="amber"),
            stage=5,
            override_scope=True,
        )

        driver.send(KEY_ESC)
        driver.wait_until(
            lambda t: "[🌐 Global]" in t and "Main Menu" in t and "AGY Override" not in t,
            quiet_ms=180,
            description="Stage 5 Esc back to Global scope MainMenu",
        )
        snap("27_return_global", 350, KeyHud("Esc", "Global Scope"))

        # ------------------------------------------------------------------
        # Stage 6: Save Loop Closure (~2.0s)
        # ------------------------------------------------------------------
        driver.send(KEY_CTRL_S)
        expected_saved_toast = f"Saved to {config_path}"
        # App.tsx renders toasts with `wrap="truncate-end"` inside the 102-col PTY,
        # so long $TMPDIR paths (e.g. macOS `/var/folders/...`) may truncate the tail.
        expected_saved_prefix = expected_saved_toast[:72]
        driver.wait_until(
            lambda t: "● saved" in t and expected_saved_prefix in t,
            quiet_ms=220,
            description="Stage 6 Ctrl+S saved toast + ● saved badge",
        )
        snap(
            "28_saved_hud",
            1050,
            KeyHud("Ctrl+S", "Saved", accent="success"),
            stage=6,
        )
        snap("29_saved_clean", 950, None)

    finally:
        driver.close()

    return frames


# ---------------------------------------------------------------------------
# HTML / SVG Cell-Exact Terminal Renderer
# ---------------------------------------------------------------------------

# Crisp full-cell vector SVGs for Powerline separators (exact 100% height join!)
POWERLINE_SVGS: dict[str, str] = {
    # U+E0B0 right solid arrow (extends 3% left so zero sub-pixel seam with left pill)
    "\uE0B0": (
        '<svg class="gl-svg" viewBox="0 0 100 200" preserveAspectRatio="none">'
        '<polygon points="-3,0 100,100 -3,200" fill="currentColor"/></svg>'
    ),
    # U+E0B2 left solid arrow (extends 3% right so zero sub-pixel seam with right pill)
    "\uE0B2": (
        '<svg class="gl-svg" viewBox="0 0 100 200" preserveAspectRatio="none">'
        '<polygon points="103,0 0,100 103,200" fill="currentColor"/></svg>'
    ),
    # U+E0B4 right rounded pill cap
    "\uE0B4": (
        '<svg class="gl-svg" viewBox="0 0 100 200" preserveAspectRatio="none">'
        '<path d="M -3 0 L 12 0 C 66 0, 100 44, 100 100 C 100 156, 66 200, 12 200 L -3 200 Z" '
        'fill="currentColor"/></svg>'
    ),
    # U+E0B6 left rounded pill cap
    "\uE0B6": (
        '<svg class="gl-svg" viewBox="0 0 100 200" preserveAspectRatio="none">'
        '<path d="M 103 0 L 88 0 C 34 0, 0 44, 0 100 C 0 156, 34 200, 88 200 L 103 200 Z" '
        'fill="currentColor"/></svg>'
    ),
    # U+E0B8 lower-left slant
    "\uE0B8": (
        '<svg class="gl-svg" viewBox="0 0 100 200" preserveAspectRatio="none">'
        '<polygon points="-3,0 0,0 100,200 -3,200" fill="currentColor"/></svg>'
    ),
    # U+E0BA lower-right slant
    "\uE0BA": (
        '<svg class="gl-svg" viewBox="0 0 100 200" preserveAspectRatio="none">'
        '<polygon points="103,0 100,0 0,200 103,200" fill="currentColor"/></svg>'
    ),
    # U+E0B1 thin right arrow
    "\uE0B1": (
        '<svg class="gl-svg" viewBox="0 0 100 200" preserveAspectRatio="none">'
        '<polyline points="8,4 92,100 8,196" fill="none" stroke="currentColor" stroke-width="14"/></svg>'
    ),
    # U+E0B3 thin left arrow
    "\uE0B3": (
        '<svg class="gl-svg" viewBox="0 0 100 200" preserveAspectRatio="none">'
        '<polyline points="92,4 8,100 92,196" fill="none" stroke="currentColor" stroke-width="14"/></svg>'
    ),
}

# Crisp cell-aligned vector SVGs for rounded box drawing (zero vertical/horizontal gaps!)
BOX_DRAWING_SVGS: dict[str, str] = {
    "─": (
        '<svg class="gl-svg" viewBox="0 0 90 190" preserveAspectRatio="none">'
        '<line x1="-2" y1="95" x2="92" y2="95" stroke="currentColor" stroke-width="13"/></svg>'
    ),
    "│": (
        '<svg class="gl-svg" viewBox="0 0 90 190" preserveAspectRatio="none">'
        '<line x1="45" y1="-2" x2="45" y2="192" stroke="currentColor" stroke-width="13"/></svg>'
    ),
    "╭": (
        '<svg class="gl-svg" viewBox="0 0 90 190" preserveAspectRatio="none">'
        '<path d="M 45 192 L 45 140 Q 45 95 92 95" fill="none" stroke="currentColor" stroke-width="13"/></svg>'
    ),
    "╮": (
        '<svg class="gl-svg" viewBox="0 0 90 190" preserveAspectRatio="none">'
        '<path d="M -2 95 Q 45 95 45 140 L 45 192" fill="none" stroke="currentColor" stroke-width="13"/></svg>'
    ),
    "╰": (
        '<svg class="gl-svg" viewBox="0 0 90 190" preserveAspectRatio="none">'
        '<path d="M 45 -2 L 45 50 Q 45 95 92 95" fill="none" stroke="currentColor" stroke-width="13"/></svg>'
    ),
    "╯": (
        '<svg class="gl-svg" viewBox="0 0 90 190" preserveAspectRatio="none">'
        '<path d="M -2 95 Q 45 95 45 50 L 45 -2" fill="none" stroke="currentColor" stroke-width="13"/></svg>'
    ),
}

# Seamless half-blocks for the 3-row Aurora/Amber BrandBanner (when bg is None)
HALF_BLOCK_BANNER_SVGS: dict[str, str] = {
    "▀": (
        '<svg class="gl-svg" viewBox="0 0 90 190" preserveAspectRatio="none">'
        '<rect x="-1" y="-1" width="92" height="97" fill="currentColor"/></svg>'
    ),
    "▄": (
        '<svg class="gl-svg" viewBox="0 0 90 190" preserveAspectRatio="none">'
        '<rect x="-1" y="94" width="92" height="97" fill="currentColor"/></svg>'
    ),
    "█": (
        '<svg class="gl-svg" viewBox="0 0 90 190" preserveAspectRatio="none">'
        '<rect x="-1" y="-1" width="92" height="192" fill="currentColor"/></svg>'
    ),
}

# Context progress bar blocks (when rendered inside a Powerline/colored cell)
BAR_BLOCK_SVGS: dict[str, str] = {
    "█": (
        '<svg class="gl-svg" viewBox="0 0 90 190" preserveAspectRatio="none">'
        '<rect x="1" y="34" width="88" height="122" rx="6" fill="currentColor"/></svg>'
    ),
    "░": (
        '<svg class="gl-svg" viewBox="0 0 90 190" preserveAspectRatio="none">'
        '<rect x="1" y="34" width="88" height="122" rx="6" fill="currentColor" fill-opacity="0.28"/></svg>'
    ),
}


def cell_colors(st: CellStyle) -> tuple[str, Optional[str]]:
    fg = st.fg or DEFAULT_FG
    bg = st.bg
    if st.inverse:
        fg, bg = (bg or DEFAULT_BG), fg
    return fg, bg


def is_emoji_or_wide(ch: str, width: int) -> bool:
    if width == 2:
        return True
    cp = ord(ch[0]) if ch else 0
    return cp >= 0x1F000 or cp in _BMP_WIDE_EMOJI


def fix_rounded_box_borders(grid: list[list[Cell]]) -> None:
    """
    Compensate for Ink 5's `@alcalzone/ansi-tokenize` width drift on BMP emojis (⏳/✨)
    and supplementary PUA Nerd Font glyphs (󰚩) inside `<Box borderStyle="round">` cards
    (such as PowerlineSetup's Glyph & Emoji Self-Check box). Moves only the trailing `│`
    and padding spaces so every rounded card border stays razor-straight without altering text.
    """
    nrows = len(grid)
    ncols = len(grid[0]) if nrows > 0 else 0
    r = 0
    while r < nrows:
        row = grid[r]
        # Detect top border `╭───...───╮`
        left_col = next((c for c in range(ncols) if row[c].ch == "╭"), None)
        right_col = (
            next((c for c in range(ncols - 1, -1, -1) if row[c].ch == "╮"), None)
            if left_col is not None
            else None
        )
        if left_col is not None and right_col is not None and right_col > left_col + 4:
            # Find matching bottom border `╰───...───╯`
            bot_r = None
            for rr in range(r + 1, nrows):
                if grid[rr][left_col].ch == "╰" and grid[rr][right_col].ch == "╯":
                    bot_r = rr
                    break
            if bot_r is not None:
                for rr in range(r + 1, bot_r):
                    inner = grid[rr]
                    if inner[left_col].ch != "│":
                        continue
                    # Locate the rightmost `│` on this row (within ±4 cols of right_col)
                    found_col = None
                    for c in range(min(ncols - 1, right_col + 4), max(left_col, right_col - 5), -1):
                        if inner[c].ch == "│":
                            found_col = c
                            break
                    if found_col is not None and found_col != right_col:
                        border_cell = inner[found_col]
                        # Ensure nothing non-blank sits between min/max of found_col and right_col
                        lo = min(found_col, right_col)
                        hi = max(found_col, right_col)
                        safe = all(
                            c == found_col or (inner[c].ch == " " and inner[c].style.bg is None)
                            for c in range(lo, hi + 1)
                        )
                        if safe:
                            inner[found_col] = Cell()
                            inner[right_col] = border_cell
                r = bot_r + 1
                continue
        r += 1


def render_grid_to_html(grid: list[list[Cell]]) -> str:
    """Render a 32x102 Cell grid into pixel-exact fixed-width cell HTML."""
    # Work on a shallow row copy so border normalization doesn't mutate caller snapshots
    work_grid = [list(row) for row in grid]
    fix_rounded_box_borders(work_grid)

    # Locate the first rounded preview card top border so BrandBanner half-blocks
    # are distinguished cleanly from progress-bar blocks (`█`/`░`) inside preview rows.
    banner_end_row = 4
    for r_idx, row in enumerate(work_grid[:8]):
        if any(c.ch == "╭" for c in row):
            banner_end_row = r_idx
            break

    row_htmls: list[str] = []

    for r_idx, row in enumerate(work_grid):
        parts: list[str] = []
        col = 0
        ncols = len(row)
        while col < ncols:
            cell = row[col]
            if cell.width == 0:
                col += 1
                continue

            ch = cell.ch
            fg, bg = cell_colors(cell.style)
            st = cell.style

            # Special geometric glyphs rendered as exact cell-fitting SVGs
            svg: Optional[str] = None
            svg_inline = False
            if ch in POWERLINE_SVGS:
                svg = POWERLINE_SVGS[ch]
                # Standalone Powerline glyphs in prose/docs (not touching any colored pill bg)
                # scale subtly to text height; statusline pills stay 100% full-height seamless!
                left_has_bg = col > 0 and row[col - 1].style.bg is not None
                right_has_bg = col + 1 < ncols and row[col + 1].style.bg is not None
                if bg is None and not left_has_bg and not right_has_bg:
                    svg_inline = True
            elif ch in BOX_DRAWING_SVGS:
                svg = BOX_DRAWING_SVGS[ch]
            elif ch in HALF_BLOCK_BANNER_SVGS and bg is None and r_idx < banner_end_row:
                svg = HALF_BLOCK_BANNER_SVGS[ch]
            elif ch in BAR_BLOCK_SVGS:
                svg = BAR_BLOCK_SVGS[ch]

            if svg is not None:
                css = [f"width:{CELL_W * cell.width}px", f"color:{fg}"]
                if bg:
                    css.append(f"background:{bg}")
                if st.dim:
                    css.append("opacity:0.65")
                cls = "c svg-c inline-pl" if svg_inline else "c svg-c"
                parts.append(f'<span class="{cls}" style="{";".join(css)}">{svg}</span>')
                col += cell.width
                continue

            # Wide / Emoji / non-ASCII symbol -> isolated fixed-width cell so zero drift!
            is_plain_ascii = (
                cell.width == 1
                and len(ch) == 1
                and 0x20 <= ord(ch) <= 0x7E
            )
            if not is_plain_ascii:
                classes = ["c"]
                if is_emoji_or_wide(ch, cell.width):
                    classes.append("em")
                if st.bold:
                    classes.append("b")
                if st.dim:
                    classes.append("d")
                if st.italic:
                    classes.append("i")
                if st.underline:
                    classes.append("u")
                css = [f"width:{CELL_W * cell.width}px", f"color:{fg}"]
                if bg:
                    css.append(f"background:{bg}")
                escaped = html.escape(ch)
                parts.append(
                    f'<span class="{" ".join(classes)}" style="{";".join(css)}">{escaped}</span>'
                )
                col += cell.width
                continue

            # Coalesce consecutive plain ASCII 1-col cells with identical style for speed
            run_chars = [ch]
            next_col = col + 1
            while next_col < ncols:
                nc = row[next_col]
                if (
                    nc.width == 1
                    and len(nc.ch) == 1
                    and 0x20 <= ord(nc.ch) <= 0x7E
                    and nc.style == st
                ):
                    run_chars.append(nc.ch)
                    next_col += 1
                else:
                    break

            run_len = len(run_chars)
            run_text = "".join(run_chars)
            # Trailing blank spaces at end of row with default bg don't need DOM nodes
            if next_col == ncols and bg is None and run_text.strip() == "":
                break

            classes = ["run"]
            if st.bold:
                classes.append("b")
            if st.dim:
                classes.append("d")
            if st.italic:
                classes.append("i")
            if st.underline:
                classes.append("u")
            css = [f"width:{CELL_W * run_len}px", f"color:{fg}"]
            if bg:
                css.append(f"background:{bg}")
            parts.append(
                f'<span class="{" ".join(classes)}" style="{";".join(css)}">'
                f"{html.escape(run_text)}</span>"
            )
            col = next_col

        row_htmls.append(f'<div class="r">{"".join(parts)}</div>')

    return "".join(row_htmls)


def build_shell_html() -> str:
    term_w = TERM_COLS * CELL_W  # 918px
    term_h = TERM_ROWS * CELL_H  # 608px
    win_pad_x = 13
    win_w = term_w + win_pad_x * 2  # 944px
    stage_pad_x = 16
    stage_pad_top = 16
    stage_pad_bottom = 22
    canvas_w = win_w + stage_pad_x * 2  # 976px
    titlebar_h = 36
    term_pad_top = 6
    term_pad_bottom = 14
    win_h = titlebar_h + term_pad_top + term_h + term_pad_bottom  # 664px
    canvas_h = win_h + stage_pad_top + stage_pad_bottom  # 702px

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * {{
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }}
  html, body {{
    width: {canvas_w}px;
    height: {canvas_h}px;
    overflow: hidden;
    background: {STAGE_BG};
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    text-rendering: geometricPrecision;
  }}
  .stage {{
    width: {canvas_w}px;
    height: {canvas_h}px;
    padding: {stage_pad_top}px {stage_pad_x}px {stage_pad_bottom}px {stage_pad_x}px;
    background: {STAGE_BG};
    display: flex;
    align-items: flex-start;
    justify-content: center;
  }}
  .window {{
    position: relative;
    width: {win_w}px;
    height: {win_h}px;
    border-radius: 13px;
    background: {DEFAULT_BG};
    border: 1px solid rgba(96, 165, 250, 0.28);
    box-shadow:
      0 10px 24px -6px rgba(0, 0, 0, 0.78),
      0 0 0 1px rgba(56, 189, 248, 0.10),
      inset 0 1px 0 rgba(255, 255, 255, 0.06);
    overflow: hidden;
  }}
  .stage.amber .window {{
    border-color: rgba(251, 191, 36, 0.44);
    box-shadow:
      0 10px 24px -6px rgba(0, 0, 0, 0.78),
      0 0 0 1px rgba(251, 191, 36, 0.16),
      inset 0 1px 0 rgba(254, 243, 199, 0.08);
  }}
  .titlebar {{
    height: {titlebar_h}px;
    background: linear-gradient(180deg, #1e1e2e 0%, {CHROME_BG} 100%);
    border-bottom: 1px solid rgba(148, 163, 184, 0.12);
    display: flex;
    align-items: center;
    justify-content: center;
    position: relative;
    padding: 0 14px;
    user-select: none;
  }}
  .lights {{
    position: absolute;
    left: 14px;
    display: flex;
    align-items: center;
    gap: 8px;
  }}
  .dot {{
    width: 12px;
    height: 12px;
    border-radius: 50%;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.25);
  }}
  .dot.red    {{ background: #ff5f56; border: 0.5px solid #e0443e; }}
  .dot.yellow {{ background: #ffbd2e; border: 0.5px solid #dea123; }}
  .dot.green  {{ background: #27c93f; border: 0.5px solid #1aab29; }}
  .title {{
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
    font-size: 12.5px;
    font-weight: 500;
    letter-spacing: 0.01em;
    color: #94a3b8;
  }}
  .title strong {{
    color: #e2e8f0;
    font-weight: 600;
  }}
  .title .dash {{
    color: #475569;
    margin: 0 4px;
  }}
  .terminal {{
    padding: {term_pad_top}px {win_pad_x}px {term_pad_bottom}px {win_pad_x}px;
    width: {win_w}px;
    height: {term_pad_top + term_h + term_pad_bottom}px;
    background: {DEFAULT_BG};
    font-family: "MesloLGS NF", "Menlo", "Apple Color Emoji", monospace;
    font-size: {FONT_SIZE}px;
    line-height: {CELL_H}px;
    font-variant-ligatures: none;
    white-space: pre;
  }}
  .r {{
    display: flex;
    flex-direction: row;
    width: {term_w}px;
    height: {CELL_H}px;
    overflow: hidden;
  }}
  .run {{
    display: inline-block;
    height: {CELL_H}px;
    line-height: {CELL_H}px;
    flex: 0 0 auto;
    white-space: pre;
    overflow: hidden;
    letter-spacing: 0;
  }}
  .c {{
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: {CELL_H}px;
    line-height: {CELL_H}px;
    flex: 0 0 auto;
    overflow: hidden;
  }}
  .c.svg-c {{
    overflow: visible;
  }}
  .gl-svg {{
    width: 100%;
    height: 100%;
    display: block;
    overflow: visible;
  }}
  .c.inline-pl .gl-svg {{
    width: 82%;
    height: 74%;
  }}
  .c.em {{
    font-family: "Apple Color Emoji", "MesloLGS NF", "Menlo", monospace;
    font-size: 13px;
  }}
  .b {{ font-weight: 700; }}
  .d {{ opacity: 0.58; }}
  .i {{ font-style: italic; }}
  .u {{ text-decoration: underline; }}

  /* Floating bottom-right Keycap HUD pill */
  .hud {{
    position: absolute;
    right: 16px;
    bottom: 13px;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 11px 5px 7px;
    border-radius: 999px;
    background: rgba(24, 24, 37, 0.92);
    border: 1px solid rgba(56, 189, 248, 0.42);
    box-shadow:
      0 6px 18px rgba(0, 0, 0, 0.55),
      0 0 12px rgba(56, 189, 248, 0.14);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
    font-size: 11.5px;
    font-weight: 500;
    color: #e2e8f0;
    opacity: 1;
  }}
  .hud.hidden {{
    opacity: 0;
    visibility: hidden;
  }}
  .hud.amber {{
    border-color: rgba(251, 191, 36, 0.58);
    box-shadow:
      0 6px 18px rgba(0, 0, 0, 0.55),
      0 0 12px rgba(251, 191, 36, 0.18);
  }}
  .hud.success {{
    border-color: rgba(110, 231, 183, 0.58);
    box-shadow:
      0 6px 18px rgba(0, 0, 0, 0.55),
      0 0 12px rgba(110, 231, 183, 0.18);
  }}
  .hud-key {{
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 22px;
    height: 20px;
    padding: 0 7px;
    border-radius: 6px;
    background: linear-gradient(180deg, #313244 0%, #242636 100%);
    border: 1px solid rgba(148, 163, 184, 0.34);
    box-shadow: 0 1px 0 rgba(0, 0, 0, 0.45);
    font-family: "MesloLGS NF", "Menlo", monospace;
    font-size: 11px;
    font-weight: 700;
    color: #7dd3fc;
  }}
  .hud.amber .hud-key {{
    color: #fde68a;
    border-color: rgba(251, 191, 36, 0.45);
  }}
  .hud.success .hud-key {{
    color: #6ee7b7;
    border-color: rgba(110, 231, 183, 0.45);
  }}
  .hud-label {{
    color: #cbd5e1;
    letter-spacing: 0.01em;
    white-space: nowrap;
  }}
</style>
</head>
<body>
  <div id="stage" class="stage">
    <div class="window">
      <div class="titlebar">
        <div class="lights">
          <span class="dot red"></span>
          <span class="dot yellow"></span>
          <span class="dot green"></span>
        </div>
        <div class="title">
          <strong>xsl</strong><span class="dash">—</span>Cross-CLI Statusline Studio
        </div>
      </div>
      <div id="terminal" class="terminal"></div>
      <div id="hud" class="hud hidden">
        <span id="hud-key" class="hud-key"></span>
        <span id="hud-label" class="hud-label"></span>
      </div>
    </div>
  </div>
</body>
</html>
"""


def render_frames_with_chromium(
    frames: list[CapturedFrame],
    frames_dir: Path,
) -> list[tuple[Path, int, Optional[int], str]]:
    """Render each captured VT100 grid via Playwright Chromium to crisp PNG frames."""
    shell_html = build_shell_html()
    term_w = TERM_COLS * CELL_W
    win_w = term_w + 26
    canvas_w = win_w + 32
    canvas_h = 36 + 6 + (TERM_ROWS * CELL_H) + 14 + 16 + 22

    rendered: list[tuple[Path, int, Optional[int], str]] = []

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(
            viewport={"width": canvas_w, "height": canvas_h},
            device_scale_factor=1,
        )
        page.set_content(shell_html, wait_until="load")
        # Wait for local MesloLGS NF font loading
        page.evaluate("() => document.fonts.ready")

        # Calibrate ASCII character advance width against CELL_W to prevent any horizontal clipping
        measured = page.evaluate(
            """() => {
                const probe = document.createElement('span');
                probe.style.fontFamily = '"MesloLGS NF", "Menlo", monospace';
                probe.style.fontSize = '14.2px';
                probe.style.position = 'absolute';
                probe.style.visibility = 'hidden';
                probe.style.whiteSpace = 'pre';
                probe.textContent = 'M'.repeat(100);
                document.body.appendChild(probe);
                const w = probe.getBoundingClientRect().width / 100;
                probe.remove();
                return w;
            }"""
        )
        if measured and abs(measured - CELL_W) > 0.05:
            # Fine-tune font-size so MesloLGS NF advance width matches CELL_W exactly
            calibrated_size = round(FONT_SIZE * (CELL_W / measured), 3)
            page.evaluate(
                f"() => {{ document.getElementById('terminal').style.fontSize = '{calibrated_size}px'; }}"
            )

        for idx, frame in enumerate(frames):
            grid_html = render_grid_to_html(frame.grid)
            hud_data = (
                {
                    "visible": frame.hud.visible,
                    "key": frame.hud.key,
                    "label": frame.hud.label,
                    "accent": frame.hud.accent,
                }
                if frame.hud is not None
                else {"visible": False, "key": "", "label": "", "accent": "aurora"}
            )
            page.evaluate(
                """([gridHtml, hud, isAmber]) => {
                    document.getElementById('terminal').innerHTML = gridHtml;
                    const stage = document.getElementById('stage');
                    stage.className = isAmber ? 'stage amber' : 'stage';
                    const hudEl = document.getElementById('hud');
                    if (hud.visible) {
                        hudEl.className = 'hud' + (hud.accent !== 'aurora' ? ' ' + hud.accent : '');
                        document.getElementById('hud-key').textContent = hud.key;
                        document.getElementById('hud-label').textContent = hud.label;
                    } else {
                        hudEl.className = 'hud hidden';
                    }
                }""",
                [grid_html, hud_data, frame.override_scope],
            )
            out_png = frames_dir / f"frame_{idx:03d}_{frame.name}.png"
            page.screenshot(path=str(out_png), type="png")
            rendered.append((out_png, frame.duration_ms, frame.stage, frame.name))

        browser.close()

    return rendered


# ---------------------------------------------------------------------------
# 2-Pass FFmpeg GIF Encoding
# ---------------------------------------------------------------------------


def encode_gif_ffmpeg(
    rendered_frames: list[tuple[Path, int, Optional[int], str]],
    output_gif: Path,
    work_dir: Path,
) -> None:
    """Encode variable-delay PNG frames into a crisp, compact 2-pass palette GIF."""
    ffmpeg = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
    if not Path(ffmpeg).exists():
        raise RuntimeError(f"ffmpeg not found at {ffmpeg}")

    concat_file = work_dir / "frames.ffconcat"
    lines = ["ffconcat version 1.0"]
    for png_path, duration_ms, _, _ in rendered_frames:
        lines.append(f"file '{png_path.as_posix()}'")
        lines.append(f"duration {duration_ms / 1000.0:.3f}")
    # Repeat final frame per ffmpeg concat demuxer requirement so last duration is respected
    last_png = rendered_frames[-1][0]
    lines.append(f"file '{last_png.as_posix()}'")
    concat_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

    palette_png = work_dir / "palette.png"
    output_gif.parent.mkdir(parents=True, exist_ok=True)

    # Pass 1: generate optimal 256-color diff palette
    pass1 = [
        ffmpeg,
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        str(concat_file),
        "-vf",
        "palettegen=max_colors=256:stats_mode=diff",
        str(palette_png),
    ]
    subprocess.run(pass1, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    # Pass 2: encode looping GIF with clean Bayer dithering + rectangle diff optimization
    pass2 = [
        ffmpeg,
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        str(concat_file),
        "-i",
        str(palette_png),
        "-lavfi",
        "[0:v][1:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle",
        "-loop",
        "0",
        str(output_gif),
    ]
    subprocess.run(pass2, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def inspect_gif(gif_path: Path, extract_keyframes_dir: Optional[Path] = None, stage_indices: Optional[dict[int, tuple[int, str]]] = None) -> dict[str, object]:
    """Validate final GIF metadata and optionally extract representative keyframes."""
    size_bytes = gif_path.stat().st_size
    with Image.open(gif_path) as im:
        width, height = im.size
        loop = im.info.get("loop", None)
        n_frames = getattr(im, "n_frames", 1)
        durations_ms: list[int] = []
        for i in range(n_frames):
            im.seek(i)
            durations_ms.append(int(im.info.get("duration", 0)))

        if extract_keyframes_dir is not None and stage_indices:
            extract_keyframes_dir.mkdir(parents=True, exist_ok=True)
            for stage_num, (frame_idx, label) in sorted(stage_indices.items()):
                clamped_idx = min(frame_idx, n_frames - 1)
                im.seek(clamped_idx)
                out_path = extract_keyframes_dir / f"stage{stage_num}_{label}.png"
                im.convert("RGBA").save(out_path)

    total_ms = sum(durations_ms)
    return {
        "path": str(gif_path),
        "width": width,
        "height": height,
        "frames": n_frames,
        "duration_s": round(total_ms / 1000.0, 2),
        "loop": loop,
        "size_bytes": size_bytes,
        "size_kb": round(size_bytes / 1024.0, 1),
        "size_mb": round(size_bytes / (1024.0 * 1024.0), 3),
    }


# ---------------------------------------------------------------------------
# Entrypoint
# ---------------------------------------------------------------------------


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Record real xstatusline TUI walkthrough into assets/demo.gif"
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT,
        help=f"Output GIF path (default: {DEFAULT_OUTPUT})",
    )
    parser.add_argument(
        "--keyframes-dir",
        type=Path,
        default=None,
        help="Optional directory to extract 6 representative GIF keyframes as PNGs",
    )
    parser.add_argument(
        "--keep-tmp",
        action="store_true",
        help="Keep temporary sandbox directory and frame PNGs for inspection",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Print captured plain-text terminal frames during recording",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    sandbox_root: Optional[Path] = None
    work_dir: Optional[Path] = None

    try:
        sandbox_root = Path(tempfile.mkdtemp(prefix="xstatusline-demo-"))
        work_dir = Path(tempfile.mkdtemp(prefix="xstatusline-frames-"))

        print(f"[1/4] Setting up isolated sandbox at {sandbox_root} ...")
        mock_home, mock_bin, config_path = setup_sandbox(sandbox_root)

        print(f"[2/4] Driving real `dist/cli.js tui` in {TERM_COLS}x{TERM_ROWS} PTY ...")
        frames = capture_storyboard(mock_home, mock_bin, config_path, verbose=args.verbose)
        total_planned_s = sum(f.duration_ms for f in frames) / 1000.0
        print(f"      Captured {len(frames)} frames ({total_planned_s:.2f}s planned duration).")

        print("[3/4] Rendering frames via Playwright Chromium (MesloLGS NF + macOS chrome) ...")
        rendered = render_frames_with_chromium(frames, work_dir)

        print(f"[4/4] Encoding 2-pass palette GIF -> {args.output} ...")
        encode_gif_ffmpeg(rendered, args.output, work_dir)

        stage_map: dict[int, tuple[int, str]] = {}
        for idx, (_, _, stage_num, fname) in enumerate(rendered):
            if stage_num is not None:
                stage_map[stage_num] = (idx, fname)

        info = inspect_gif(args.output, args.keyframes_dir, stage_map)
        print("Done!", json.dumps(info, indent=2))

        if info["size_bytes"] > 2.5 * 1024 * 1024:
            print(
                f"WARNING: GIF size {info['size_mb']} MB exceeds 2.5 MB target!",
                file=sys.stderr,
            )
            return 1
        return 0
    finally:
        if not args.keep_tmp:
            if sandbox_root is not None and sandbox_root.exists():
                shutil.rmtree(sandbox_root, ignore_errors=True)
            if work_dir is not None and work_dir.exists():
                shutil.rmtree(work_dir, ignore_errors=True)
        else:
            print(f"[keep-tmp] Sandbox: {sandbox_root}, Frames: {work_dir}")


if __name__ == "__main__":
    raise SystemExit(main())
