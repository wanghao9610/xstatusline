import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getMockStatusContext } from '../src/adapters/fixtures.js';
import { parsePayload } from '../src/adapters/registry.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { resolveConfigForHarness } from '../src/config/store.js';
import {
  CODEX_PROTOCOL_VERSION,
  CODEX_RESOURCE_URI,
  CODEX_STATE_META_KEY,
  CODEX_TOOL_NAME,
  createCodexMcpHandler,
  createCodexSpeedTracker,
  startCodexMcpServer,
  type JsonRpcResponse,
} from '../src/mcp/codex-server.js';
import { createCodexMcpRenderFn } from '../src/commands/mcp-cmd.js';
import {
  CODEX_LIMITS,
  measureCodexUiTree,
  measureCodexUiTreeWidth,
  renderCodexTreePreviewAnsi,
  renderCodexUiTree,
  type CodexElement,
  type CodexTextElement,
  type CodexUiTree,
} from '../src/render/codex-ui.js';
import { sampleGradientStopColor } from '../src/render/gradient.js';
import {
  createFlexSegment,
  createSeparatorSegment,
  createWidgetSegment,
  type RenderedLine,
} from '../src/render/ir.js';
import { displayWidth, stripAnsiCodes } from '../src/render/width.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODEX_STATE_FIXTURE = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-state.json'), 'utf8'),
);

const VALID_CODEX_ELEMENT_TYPES = new Set([
  'col',
  'row',
  'text',
  'link',
  'bold',
  'italic',
  'underline',
]);
const VALID_CODEX_NAMED_COLORS = new Set([
  'primary',
  'surface',
  'accent',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'status-model',
  'status-path',
  'status-branch',
  'status-state',
  'status-usage',
  'status-limit',
  'status-metadata',
  'status-mode',
  'status-thread',
  'status-progress',
]);

function assertValidCodexColor(color: unknown): void {
  expect(typeof color).toBe('string');
  const s = color as string;
  const ok = VALID_CODEX_NAMED_COLORS.has(s) || /^#[0-9a-fA-F]{6}$/.test(s);
  expect(ok, `Invalid Codex color "${s}"`).toBe(true);
}

function assertValidCodexTree(tree: CodexUiTree): void {
  const metrics = measureCodexUiTree(tree);
  expect(metrics.jsonBytes).toBeLessThanOrEqual(CODEX_LIMITS.MAX_JSON_BYTES);
  expect(metrics.leafTextBytes).toBeLessThanOrEqual(CODEX_LIMITS.MAX_LEAF_TEXT_BYTES);
  expect(metrics.nodeCount).toBeLessThanOrEqual(CODEX_LIMITS.MAX_NODES);
  expect(metrics.maxDepth).toBeLessThanOrEqual(CODEX_LIMITS.MAX_DEPTH);

  const walk = (node: CodexElement | null): void => {
    if (node === null || typeof node === 'string') {
      return;
    }
    expect(VALID_CODEX_ELEMENT_TYPES.has(node.type)).toBe(true);
    expect(Array.isArray(node.children)).toBe(true);

    if (node.type === 'col') {
      expect(typeof node.props.gap).toBe('number');
      expect(Number.isInteger(node.props.gap)).toBe(true);
      expect(node.props.gap).toBeGreaterThanOrEqual(0);
      // Codex `ColProps` ONLY accepts `gap` (no `background`, `wrap`, or `justify`).
      expect('background' in node.props).toBe(false);
      expect('wrap' in node.props).toBe(false);
      expect('justify' in node.props).toBe(false);
    }

    if (node.type === 'row') {
      expect(typeof node.props.gap).toBe('number');
      expect(Number.isInteger(node.props.gap)).toBe(true);
      expect(node.props.gap).toBeGreaterThanOrEqual(0);
      if (node.props.background !== undefined && node.props.background !== null) {
        assertValidCodexColor(node.props.background);
      }
    }

    if (node.type === 'text') {
      // CRITICAL Codex 0.173 rule: `background` MUST NEVER exist on `text`!
      expect('background' in (node.props ?? {})).toBe(false);
      if (node.props?.color !== undefined && node.props.color !== null) {
        assertValidCodexColor(node.props.color);
      }
    }

    if (node.type === 'link') {
      expect(node.props.href.startsWith('http://') || node.props.href.startsWith('https://')).toBe(
        true,
      );
      expect(/[\u0000-\u001F\u007F]/.test(node.props.href)).toBe(false);
      expect(Buffer.byteLength(node.props.href, 'utf8')).toBeLessThanOrEqual(
        CODEX_LIMITS.MAX_LINK_HREF_BYTES,
      );
    }

    for (const child of node.children) {
      walk(child);
    }
  };

  walk(tree);
}

describe('renderCodexUiTree', () => {
  const status = getMockStatusContext('codex');
  const baseConfig = resolveConfigForHarness(createDefaultConfig(), 'codex');

  it('returns null when no visible segments exist', () => {
    expect(renderCodexUiTree([], baseConfig, status)).toBeNull();
    expect(renderCodexUiTree([{ segments: [] }], baseConfig, status)).toBeNull();
  });

  it('puts background ONLY on row (never text) and enforces required gap on every row', () => {
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: '1',
            widgetType: 'harness',
            text: 'CDX',
            fg: '#1e1e2e',
            bg: '#a6e3a1',
            bold: true,
            priority: 90,
          }),
          createWidgetSegment({
            id: '2',
            widgetType: 'model',
            text: 'GPT-6.2-Sol (xhigh)',
            fg: 'widgets.model',
            priority: 85,
          }),
          createFlexSegment('flex-1'),
          createWidgetSegment({
            id: '3',
            widgetType: 'rate-limit-5h',
            text: '5h 48%',
            fg: 'warn',
            priority: 75,
          }),
        ],
      },
    ];

    const tree = renderCodexUiTree(lines, baseConfig, status);
    expect(tree).not.toBeNull();
    assertValidCodexTree(tree);

    // Root row should use justify: 'between' because of flex-separator
    expect(typeof tree).toBe('object');
    if (tree && typeof tree === 'object' && tree.type === 'row') {
      expect(tree.props.justify).toBe('between');
      expect(tree.props.gap).toBeGreaterThanOrEqual(0);
    }

    // Verify background is present on a row wrapping the badge
    const serialized = JSON.stringify(tree);
    expect(serialized).toContain('"background":"#a6e3a1"');
    expect(serialized).not.toContain('"type":"column"');
  });

  it('only emits Codex link nodes for http/https URLs and skips file/vscode/unsafe URIs', () => {
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'cwd',
            widgetType: 'cwd',
            text: '\u001B[36m~/projects/xstatusline\u001B[0m',
            linkUrl: 'vscode://file/Users/dev/projects/xstatusline',
            priority: 60,
          }),
          createWidgetSegment({
            id: 'bad-ctrl',
            widgetType: 'custom-text',
            text: 'CtrlLink',
            linkUrl: 'https://example.com/bad\nurl',
            priority: 55,
          }),
          createWidgetSegment({
            id: 'pr',
            widgetType: 'custom-text',
            text: 'PR #42',
            linkUrl: 'https://github.com/dev/xstatusline/pull/42',
            fg: 'accent',
            priority: 50,
          }),
        ],
      },
    ];

    const tree = renderCodexUiTree(lines, baseConfig, status);
    assertValidCodexTree(tree);
    const json = JSON.stringify(tree);
    expect(json).not.toContain('vscode://');
    expect(json).not.toContain('example.com/bad');
    expect(json).not.toContain('\u001B[');
    expect(json).toContain('"type":"link"');
    expect(json).toContain('https://github.com/dev/xstatusline/pull/42');
  });

  it('respects codex.maxItems by keeping highest-priority widgets in original order', () => {
    const cappedConfig = {
      ...baseConfig,
      codex: { mode: 'mcp' as const, compact: false, maxItems: 2 },
    };
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'a',
            widgetType: 'custom-text',
            text: 'first-hi',
            priority: 90,
          }),
          createWidgetSegment({
            id: 'b',
            widgetType: 'custom-text',
            text: 'drop-lo',
            priority: 10,
          }),
          createWidgetSegment({
            id: 'c',
            widgetType: 'custom-text',
            text: 'last-hi',
            priority: 80,
          }),
        ],
      },
    ];
    const tree = renderCodexUiTree(lines, cappedConfig, status);
    assertValidCodexTree(tree);
    const json = JSON.stringify(tree);
    expect(json).toContain('first-hi');
    expect(json).toContain('last-hi');
    expect(json).not.toContain('drop-lo');
    expect(json.indexOf('first-hi')).toBeLessThan(json.indexOf('last-hi'));
  });

  it('supports powerline pill mode, merged widgets, and colorLevel=none', () => {
    const plConfig = {
      ...baseConfig,
      powerline: { ...baseConfig.powerline, enabled: true },
    };
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'bar',
            widgetType: 'context-bar',
            text: '████░░░░',
            fg: 'info',
            mergeWithNext: true,
            priority: 80,
          }),
          createWidgetSegment({
            id: 'pct',
            widgetType: 'context-percentage',
            text: '55%',
            fg: 'info',
            priority: 80,
          }),
          createSeparatorSegment('s1', ' │ '),
          createWidgetSegment({
            id: 'cost',
            widgetType: 'session-cost',
            text: '$0.30',
            fg: 'success',
            priority: 70,
          }),
        ],
      },
    ];

    const plTree = renderCodexUiTree(lines, plConfig, status);
    assertValidCodexTree(plTree);
    expect(JSON.stringify(plTree)).toContain('"background":');

    const noColorTree = renderCodexUiTree(lines, { ...plConfig, colorLevel: 'none' }, status);
    assertValidCodexTree(noColorTree);
    expect(JSON.stringify(noColorTree)).not.toContain('"background":');
    expect(JSON.stringify(noColorTree)).not.toContain('"color":');
  });

  it('enforces Codex hard limits (<=256 nodes, <=16KiB leaf text, <=64KiB JSON, depth <=16)', () => {
    // 1. Excessive node count (160 widgets would easily blow past 256 nodes)
    const manySegments = Array.from({ length: 160 }, (_, idx) =>
      createWidgetSegment({
        id: `seg-${idx}`,
        widgetType: 'custom-text',
        text: `item-${idx}`,
        fg: '#cdd6f4',
        priority: idx === 0 ? 100 : 10,
      }),
    );

    const trimmedNodesTree = renderCodexUiTree([{ segments: manySegments }], baseConfig, status);
    expect(trimmedNodesTree).not.toBeNull();
    assertValidCodexTree(trimmedNodesTree);
    // Highest-priority segment must survive
    expect(JSON.stringify(trimmedNodesTree)).toContain('item-0');

    // 2. Massive single-segment leaf text (25 KiB > 16 KiB limit)
    const hugeLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'huge',
            widgetType: 'custom-text',
            text: 'A'.repeat(25_000),
            fg: 'accent',
            priority: 90,
          }),
        ],
      },
    ];
    const truncatedLeafTree = renderCodexUiTree(hugeLines, baseConfig, status);
    expect(truncatedLeafTree).not.toBeNull();
    assertValidCodexTree(truncatedLeafTree);
  });

  it('renders readable ANSI previews via renderCodexTreePreviewAnsi with maxWidth truncation', () => {
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: '1',
            widgetType: 'harness',
            text: 'CDX',
            fg: '#1e1e2e',
            bg: '#a6e3a1',
            bold: true,
            priority: 95,
          }),
          createWidgetSegment({
            id: '2',
            widgetType: 'model',
            text: 'GPT-6.2-Sol (xhigh)',
            fg: '#cdd6f4',
            priority: 90,
          }),
          createFlexSegment('flex'),
          createWidgetSegment({
            id: '3',
            widgetType: 'rate-limit-5h',
            text: '5h 48%',
            fg: 'warn',
            priority: 80,
          }),
        ],
      },
    ];

    const tree = renderCodexUiTree(lines, baseConfig, status);
    const fullPreview = renderCodexTreePreviewAnsi(tree, 80);
    expect(fullPreview).toContain('\u001B[');
    expect(stripAnsiCodes(fullPreview)).toContain('CDX');
    expect(stripAnsiCodes(fullPreview)).toContain('GPT-6.2-Sol (xhigh)');
    expect(stripAnsiCodes(fullPreview)).toContain('5h 48%');
    expect(displayWidth(fullPreview)).toBeLessThanOrEqual(80);

    const narrowPreview = renderCodexTreePreviewAnsi(tree, 20);
    expect(displayWidth(narrowPreview)).toBeLessThanOrEqual(20);
    expect(renderCodexTreePreviewAnsi(null)).toBe('');
  });

  it('splits 3-segment flex layouts into 3 distinct justify="between" groups in tree and preview ANSI', () => {
    const threeSegLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: '1',
            widgetType: 'model',
            text: 'GPT-6.2-Sol (xhigh)',
            priority: 92,
          }),
          createWidgetSegment({
            id: '2',
            widgetType: 'context-length',
            text: '110k/200k',
            priority: 75,
          }),
          createWidgetSegment({ id: '3', widgetType: 'cache-rate', text: '🔥 59%', priority: 54 }),
          createWidgetSegment({
            id: '4',
            widgetType: 'token-speed',
            text: '⚡ 46.8 t/s',
            priority: 58,
          }),
          createFlexSegment('f1'),
          createWidgetSegment({
            id: '5',
            widgetType: 'cwd',
            text: '📂 xstatusline',
            priority: 70,
          }),
          createWidgetSegment({ id: '6', widgetType: 'git-branch', text: ' main', priority: 68 }),
          createWidgetSegment({
            id: '7',
            widgetType: 'git-changes',
            text: '*+96 -12',
            priority: 60,
          }),
          createFlexSegment('f2'),
          createWidgetSegment({
            id: '8',
            widgetType: 'rate-limit-5h',
            text: '5h 48% (2h15m)',
            priority: 80,
          }),
          createWidgetSegment({
            id: '9',
            widgetType: 'rate-limit-weekly',
            text: '7d 24% (3d4h)',
            priority: 62,
          }),
        ],
      },
    ];

    const tree = renderCodexUiTree(threeSegLines, baseConfig, status);
    expect(tree).not.toBeNull();
    assertValidCodexTree(tree);

    expect(typeof tree).toBe('object');
    if (tree && typeof tree === 'object' && tree.type === 'row') {
      expect(tree.props.justify).toBe('between');
      expect(tree.children).toHaveLength(3);
      expect(JSON.stringify(tree.children[0])).toContain('GPT-6.2-Sol (xhigh)');
      expect(JSON.stringify(tree.children[0])).toContain('⚡ 46.8 t/s');
      expect(JSON.stringify(tree.children[1])).toContain('📂 xstatusline');
      expect(JSON.stringify(tree.children[1])).toContain('*+96 -12');
      expect(JSON.stringify(tree.children[2])).toContain('5h 48% (2h15m)');
      expect(JSON.stringify(tree.children[2])).toContain('7d 24% (3d4h)');
    }

    const preview = renderCodexTreePreviewAnsi(tree, 140);
    const plain = stripAnsiCodes(preview);
    expect(displayWidth(preview)).toBe(140);
    expect(plain.startsWith('GPT-6.2-Sol (xhigh)')).toBe(true);
    expect(plain.endsWith('7d 24% (3d4h)')).toBe(true);
    // Two distinct multi-space flex gaps separating the 3 groups
    const multiSpaceGaps = plain.match(/ {2,}/g) ?? [];
    expect(multiSpaceGaps.length).toBe(2);
  });

  it('emits symmetric Powerline arrow and round caps, transition rows, and padded single-widget pills within CODEX_LIMITS', () => {
    const nineWidgetThreeSegLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: '1',
            widgetType: 'model',
            text: 'GPT-6.2-Sol (xhigh)',
            fg: 'widgets.model',
            priority: 92,
          }),
          createWidgetSegment({
            id: '2',
            widgetType: 'context-length',
            text: '110k/200k',
            fg: 'widgets.context',
            priority: 75,
          }),
          createWidgetSegment({
            id: '3',
            widgetType: 'cache-rate',
            text: '🔥 59%',
            fg: 'info',
            priority: 54,
          }),
          createWidgetSegment({
            id: '4',
            widgetType: 'token-speed',
            text: '⚡ 46.8 t/s',
            fg: 'warn',
            priority: 58,
          }),
          createFlexSegment('f1'),
          createWidgetSegment({
            id: '5',
            widgetType: 'cwd',
            text: '📂 xstatusline',
            fg: 'widgets.cwd',
            priority: 70,
          }),
          createWidgetSegment({
            id: '6',
            widgetType: 'git-branch',
            text: ' main',
            fg: 'widgets.git',
            priority: 68,
          }),
          createWidgetSegment({
            id: '7',
            widgetType: 'git-changes',
            text: '*+96 -12',
            fg: 'widgets.gitDirty',
            priority: 60,
          }),
          createFlexSegment('f2'),
          createWidgetSegment({
            id: '8',
            widgetType: 'rate-limit-5h',
            text: '5h 48% (2h15m)',
            fg: 'widgets.quota',
            priority: 80,
          }),
          createWidgetSegment({
            id: '9',
            widgetType: 'rate-limit-weekly',
            text: '7d 24% (3d4h)',
            fg: 'widgets.quota',
            priority: 62,
          }),
        ],
      },
    ];

    // 1. Arrow Powerline style ( / ) at wide width (160 cols so all 9 pills stay visible)
    const wideStatus = getMockStatusContext('codex', { terminalWidth: 160 });
    const arrowConfig = {
      ...baseConfig,
      powerline: {
        ...baseConfig.powerline,
        enabled: true,
        style: 'arrow' as const,
        startCap: '\uE0B2',
        endCap: '\uE0B0',
      },
    };
    const arrowTree = renderCodexUiTree(nineWidgetThreeSegLines, arrowConfig, wideStatus);
    expect(arrowTree).not.toBeNull();
    assertValidCodexTree(arrowTree);

    const arrowMetrics = measureCodexUiTree(arrowTree);
    expect(arrowMetrics.nodeCount).toBeLessThanOrEqual(CODEX_LIMITS.MAX_NODES);
    expect(arrowMetrics.maxDepth).toBeLessThanOrEqual(CODEX_LIMITS.MAX_DEPTH);
    expect(arrowMetrics.jsonBytes).toBeLessThanOrEqual(CODEX_LIMITS.MAX_JSON_BYTES);

    expect(arrowTree && typeof arrowTree === 'object' && arrowTree.type === 'row').toBe(true);
    if (arrowTree && typeof arrowTree === 'object' && arrowTree.type === 'row') {
      expect(arrowTree.props.justify).toBe('between');
      expect(arrowTree.children).toHaveLength(3);

      // Left run: gap 0, leading  cap, padded single-widget pill [' ', text, ' '], right-pointing  transition, trailing  cap
      const leftRun = arrowTree.children[0];
      expect(leftRun && typeof leftRun === 'object' && leftRun.type === 'row').toBe(true);
      if (leftRun && typeof leftRun === 'object' && leftRun.type === 'row') {
        expect(leftRun.props.gap).toBe(0);
        // Leading cap
        expect(leftRun.children[0]).toEqual({
          type: 'text',
          props: { color: '#313244' },
          children: ['\uE0B2'],
        });
        // Single-widget pill 0 padded on both sides inside colored row (U+00A0 so Codex preserves it)
        const pill0 = leftRun.children[1];
        expect(pill0 && typeof pill0 === 'object' && pill0.type === 'row').toBe(true);
        if (pill0 && typeof pill0 === 'object' && pill0.type === 'row') {
          expect(pill0.props.gap).toBe(0);
          expect(pill0.props.background).toBe('#313244');
          expect(pill0.children[0]).toBe('\u00A0');
          expect(pill0.children[pill0.children.length - 1]).toBe('\u00A0');
        }
        // Transition 0->1 flows  (fg = pill0 bg #313244, row background = pill1 bg #45475a)
        expect(leftRun.children[2]).toEqual({
          type: 'row',
          props: { gap: 0, background: '#45475a', wrap: 'nowrap' },
          children: [{ type: 'text', props: { color: '#313244' }, children: ['\uE0B0'] }],
        });
        // Trailing cap 
        const lastLeft = leftRun.children[leftRun.children.length - 1];
        expect(lastLeft && typeof lastLeft === 'object' && lastLeft.type === 'text').toBe(true);
        if (lastLeft && typeof lastLeft === 'object' && lastLeft.type === 'text') {
          expect(lastLeft.children).toEqual(['\uE0B0']);
        }
      }

      // Right run (isRightSide === true): transitions flow  (fg = nextBg, row background = pillBg)
      const rightRun = arrowTree.children[2];
      expect(rightRun && typeof rightRun === 'object' && rightRun.type === 'row').toBe(true);
      if (rightRun && typeof rightRun === 'object' && rightRun.type === 'row') {
        expect(rightRun.props.gap).toBe(0);
        // children: [startCap, pill0, transition(), pill1, endCap]
        expect(rightRun.children).toHaveLength(5);
        expect(rightRun.children[2]).toEqual({
          type: 'row',
          props: { gap: 0, background: '#45475a', wrap: 'nowrap' },
          children: [{ type: 'text', props: { color: '#313244' }, children: ['\uE0B2'] }],
        });
      }
    }

    // Preview ANSI renders symmetric caps, arrows, and padded pill text cleanly
    const arrowPreview = renderCodexTreePreviewAnsi(arrowTree, 160);
    const arrowPlain = stripAnsiCodes(arrowPreview);
    expect(arrowPlain.startsWith('\uE0B2 GPT-6.2-Sol (xhigh) \uE0B0 110k/200k ')).toBe(true);
    expect(arrowPlain).toContain('\uE0B2 5h 48% (2h15m) \uE0B2 7d 24% (3d4h) \uE0B0');
    expect(displayWidth(arrowPreview)).toBeLessThanOrEqual(160);

    // 2. Round Powerline style ( / )
    const roundConfig = {
      ...baseConfig,
      powerline: {
        ...baseConfig.powerline,
        enabled: true,
        style: 'round' as const,
        startCap: '\uE0B6',
        endCap: '\uE0B4',
      },
    };
    const roundTree = renderCodexUiTree(nineWidgetThreeSegLines, roundConfig, wideStatus);
    expect(roundTree).not.toBeNull();
    assertValidCodexTree(roundTree);
    const roundPlain = stripAnsiCodes(renderCodexTreePreviewAnsi(roundTree, 160));
    expect(roundPlain.startsWith('\uE0B6 GPT-6.2-Sol (xhigh) \uE0B4 110k/200k ')).toBe(true);
    expect(roundPlain).toContain('\uE0B6 5h 48% (2h15m) \uE0B6 7d 24% (3d4h) \uE0B4');

    // 3. Same-bg adjacent pills / thin style emits thin divider inside row
    const sameBgLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'a',
            widgetType: 'model',
            text: 'GPT-6.2-Sol',
            bg: '#313244',
            priority: 90,
          }),
          createWidgetSegment({
            id: 'b',
            widgetType: 'session-cost',
            text: '$0.10',
            bg: '#313244',
            priority: 80,
          }),
        ],
      },
    ];
    const sameBgTree = renderCodexUiTree(sameBgLines, arrowConfig, status);
    assertValidCodexTree(sameBgTree);
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(sameBgTree, 80))).toBe(
      '\uE0B2 GPT-6.2-Sol \uE0B1 $0.10 \uE0B0',
    );
  });

  it('uses gap=0 and left/right pill padding when powerline.enabled=true and powerline.style="none"', () => {
    const flatPillConfig = {
      ...baseConfig,
      powerline: {
        ...baseConfig.powerline,
        enabled: true,
        style: 'none' as const,
        startCap: '',
        endCap: '',
      },
    };
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: '1',
            widgetType: 'model',
            text: 'GPT-6.2-Sol (high)',
            fg: 'widgets.model',
            priority: 90,
          }),
          createWidgetSegment({
            id: '2',
            widgetType: 'context-length',
            text: '28.7k/828k',
            fg: 'widgets.context',
            priority: 80,
          }),
          createWidgetSegment({
            id: '3',
            widgetType: 'cache-rate',
            text: '🔥 52%',
            fg: 'info',
            priority: 70,
          }),
        ],
      },
    ];

    const tree = renderCodexUiTree(lines, flatPillConfig, status);
    expect(tree).not.toBeNull();
    assertValidCodexTree(tree);

    expect(tree && typeof tree === 'object' && tree.type === 'row').toBe(true);
    if (tree && typeof tree === 'object' && tree.type === 'row') {
      // Group row uses gap: 0 so flat colored pill blocks connect seamlessly left-to-right
      expect(tree.props.gap).toBe(0);
      expect(tree.children).toHaveLength(3);
      for (const pill of tree.children) {
        expect(pill && typeof pill === 'object' && pill.type === 'row').toBe(true);
        if (pill && typeof pill === 'object' && pill.type === 'row') {
          expect(pill.props.background).toBeDefined();
          expect(pill.children[0]).toBe('\u00A0');
          expect(pill.children[pill.children.length - 1]).toBe('\u00A0');
        }
      }
    }

    const previewAnsi = renderCodexTreePreviewAnsi(tree, 100);
    expect(previewAnsi).not.toContain('\u001B[0m \u001B[');
    const previewPlain = stripAnsiCodes(previewAnsi);
    expect(previewPlain).toBe(' GPT-6.2-Sol (high)  28.7k/828k  🔥 52% ');
    expect(previewPlain).not.toContain('\uE0B0');
    expect(previewPlain).not.toContain('\uE0B2');

    // Flex-separated groups keep gap=0 within each group and justify="between" across groups
    const flexLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: '1',
            widgetType: 'model',
            text: 'GPT-6.2-Sol',
            fg: 'widgets.model',
            priority: 90,
          }),
          createWidgetSegment({
            id: '2',
            widgetType: 'context-percentage',
            text: '55%',
            fg: 'widgets.context',
            priority: 85,
          }),
          createFlexSegment('f1'),
          createWidgetSegment({
            id: '3',
            widgetType: 'cwd',
            text: 'repo',
            fg: 'widgets.cwd',
            priority: 70,
          }),
          createWidgetSegment({
            id: '4',
            widgetType: 'git-branch',
            text: 'main',
            fg: 'widgets.git',
            priority: 75,
          }),
          createFlexSegment('f2'),
          createWidgetSegment({
            id: '5',
            widgetType: 'rate-limit-5h',
            text: '5h 48%',
            fg: 'widgets.quota',
            priority: 80,
          }),
          createWidgetSegment({
            id: '6',
            widgetType: 'rate-limit-weekly',
            text: '7d 31%',
            fg: 'widgets.quota',
            priority: 75,
          }),
        ],
      },
    ];
    const flexTree = renderCodexUiTree(flexLines, flatPillConfig, status);
    assertValidCodexTree(flexTree);
    expect(flexTree && typeof flexTree === 'object' && flexTree.type === 'row').toBe(true);
    if (flexTree && typeof flexTree === 'object' && flexTree.type === 'row') {
      expect(flexTree.props.justify).toBe('between');
      expect(flexTree.children).toHaveLength(3);
      for (const group of flexTree.children) {
        expect(group && typeof group === 'object' && group.type === 'row').toBe(true);
        if (group && typeof group === 'object' && group.type === 'row') {
          expect(group.props.gap).toBe(0);
        }
      }
    }
    const flexPreviewPlain = stripAnsiCodes(renderCodexTreePreviewAnsi(flexTree, 80));
    expect(flexPreviewPlain.startsWith(' GPT-6.2-Sol  55% ')).toBe(true);
    expect(flexPreviewPlain).toContain(' repo  main ');
    expect(flexPreviewPlain.endsWith(' 5h 48%  7d 31% ')).toBe(true);
    expect(flexPreviewPlain.match(/ {3,}/g)?.length).toBe(2);
  });

  it('gracefully drops Powerline glyph wrappers before dropping widgets when approaching the 256-node limit', () => {
    const arrowConfig = {
      ...baseConfig,
      truncateMode: 'none' as const,
      powerline: {
        ...baseConfig.powerline,
        enabled: true,
        style: 'arrow' as const,
        startCap: '\uE0B2',
        endCap: '\uE0B0',
      },
    };
    // 35 pills: with Powerline transitions = 1 + 4 + 34*3 + 35*5 = 282 nodes (> 256);
    // without Powerline transition wrappers = 1 + 35*5 = 176 nodes (<= 256) -> all 35 widgets survive!
    const thirtyFiveSegments = Array.from({ length: 35 }, (_, idx) =>
      createWidgetSegment({
        id: `p-${idx}`,
        widgetType: 'custom-text',
        text: `w${idx}`,
        fg: '#cdd6f4',
        priority: 50,
      }),
    );

    const tree = renderCodexUiTree([{ segments: thirtyFiveSegments }], arrowConfig, status);
    expect(tree).not.toBeNull();
    assertValidCodexTree(tree);
    const json = JSON.stringify(tree);
    expect(json).toContain('w0');
    expect(json).toContain('w34');
    expect(json).not.toContain('\uE0B0');
  });

  it('fits Codex UiTree strictly within terminal width to prevent 2-line pill wrapping across smart, drop, ellipsis, and none modes', () => {
    const roundConfig = {
      ...baseConfig,
      truncateMode: 'smart' as const,
      powerline: {
        ...baseConfig.powerline,
        enabled: true,
        style: 'round' as const,
        startCap: '\uE0B6',
        endCap: '\uE0B4',
      },
    };

    // Mirrors a real 128-col 3-flex Powerline layout (9 pills, including merged context-length + percentage)
    // rendered in a 126-col Codex pane (121 effective cols after CODEX_FOOTER_CHROME_MARGIN=5).
    const fullLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'model',
            widgetType: 'model',
            text: 'GPT-6.2-Sol (xhigh)',
            fg: 'widgets.model',
            priority: 92,
          }),
          createWidgetSegment({
            id: 'ctx-len',
            widgetType: 'context-length',
            text: '0/1M',
            fg: 'muted',
            mergeWithNext: true,
            priority: 75,
          }),
          createWidgetSegment({
            id: 'ctx-pct',
            widgetType: 'context-percentage',
            text: '0%',
            fg: 'muted',
            priority: 85,
          }),
          createWidgetSegment({
            id: 'cache',
            widgetType: 'cache-rate',
            text: '\uF2DC 0%',
            fg: 'muted',
            priority: 54,
          }),
          createWidgetSegment({
            id: 'speed',
            widgetType: 'token-speed',
            text: '\uF0E7 0.0 t/s',
            fg: 'muted',
            priority: 58,
          }),
          createFlexSegment('f1'),
          createWidgetSegment({
            id: 'cwd',
            widgetType: 'cwd',
            text: '\uF07B xstatusline',
            fg: 'widgets.cwd',
            priority: 70,
          }),
          createWidgetSegment({
            id: 'branch',
            widgetType: 'git-branch',
            text: '\uE0A0 main',
            fg: 'widgets.git',
            priority: 68,
          }),
          createWidgetSegment({
            id: 'changes',
            widgetType: 'git-changes',
            text: '*+7181 -2657',
            fg: 'widgets.gitDirty',
            priority: 60,
          }),
          createFlexSegment('f2'),
          createWidgetSegment({
            id: 'rl5h',
            widgetType: 'rate-limit-5h',
            text: '5h 2% (4h18m)',
            fg: 'widgets.quota',
            priority: 80,
          }),
          createWidgetSegment({
            id: 'rl7d',
            widgetType: 'rate-limit-weekly',
            text: '7d 5% (6d18h)',
            fg: 'widgets.quota',
            priority: 62,
          }),
        ],
      },
    ];

    // 1. Wide terminal (160 cols): all 9 pills preserved (natural width = 128 cols)
    const wideTree = renderCodexUiTree(
      fullLines,
      roundConfig,
      getMockStatusContext('codex', { terminalWidth: 160 }),
    );
    assertValidCodexTree(wideTree);
    expect(measureCodexUiTreeWidth(wideTree)).toBe(128);
    expect(JSON.stringify(wideTree)).toContain('\uF2DC 0%');

    // 2. 121 effective cols (126-col Codex pane): drops only lowest-priority `cache-rate` (54) -> 121 cols!
    const fitted121 = renderCodexUiTree(
      fullLines,
      roundConfig,
      getMockStatusContext('codex', { terminalWidth: 121 }),
    );
    assertValidCodexTree(fitted121);
    expect(measureCodexUiTreeWidth(fitted121)).toBeLessThanOrEqual(121);
    const json121 = JSON.stringify(fitted121);
    expect(json121).not.toContain('\uF2DC 0%');
    expect(json121).toContain('0/1M');
    expect(json121).toContain('0%');
    expect(json121).toContain('5h 2% (4h18m)');
    expect(json121).toContain('7d 5% (6d18h)');
    expect(json121).toContain('\uF0E7 0.0 t/s');

    // 3. Narrow terminal (90 cols): drops low-priority pills atomically (merged context pill stays together)
    const fitted90 = renderCodexUiTree(
      fullLines,
      roundConfig,
      getMockStatusContext('codex', { terminalWidth: 90 }),
    );
    assertValidCodexTree(fitted90);
    expect(measureCodexUiTreeWidth(fitted90)).toBeLessThanOrEqual(90);
    const json90 = JSON.stringify(fitted90);
    expect(json90).toContain('GPT-6.2-Sol (xhigh)');
    expect(json90).toContain('0/1M');
    expect(json90).toContain('0%');
    expect(json90).toContain('5h 2% (4h18m)');
    expect(json90).not.toContain('*+7181 -2657');

    // 4. Ultra-narrow (15 cols): drops down to highest-priority model pill and ellipsis-truncates text cleanly
    const fitted15 = renderCodexUiTree(
      fullLines,
      roundConfig,
      getMockStatusContext('codex', { terminalWidth: 15 }),
    );
    assertValidCodexTree(fitted15);
    expect(measureCodexUiTreeWidth(fitted15)).toBeLessThanOrEqual(15);
    expect(JSON.stringify(fitted15)).toContain('…');

    // 5. `truncateMode: 'ellipsis'` trims rightmost pill text with `…` without dropping middle pills first
    const ellipsisTree = renderCodexUiTree(
      fullLines,
      { ...roundConfig, truncateMode: 'ellipsis' },
      getMockStatusContext('codex', { terminalWidth: 121 }),
    );
    assertValidCodexTree(ellipsisTree);
    expect(measureCodexUiTreeWidth(ellipsisTree)).toBeLessThanOrEqual(121);
    const ellipsisJson = JSON.stringify(ellipsisTree);
    expect(ellipsisJson).toContain('\uF2DC 0%');
    expect(ellipsisJson).toContain('7d 5%…');

    // 6. `truncateMode: 'none'` leaves natural width untouched (still respecting CODEX_LIMITS)
    const noneTree = renderCodexUiTree(
      fullLines,
      { ...roundConfig, truncateMode: 'none' },
      getMockStatusContext('codex', { terminalWidth: 80 }),
    );
    assertValidCodexTree(noneTree);
    expect(measureCodexUiTreeWidth(noneTree)).toBe(128);

    // 7. `flexMode: 'full-minus-40'` applies the reduced column budget (120 -> 80)
    const minus40Tree = renderCodexUiTree(
      fullLines,
      { ...roundConfig, flexMode: 'full-minus-40' },
      getMockStatusContext('codex', { terminalWidth: 120 }),
    );
    assertValidCodexTree(minus40Tree);
    expect(measureCodexUiTreeWidth(minus40Tree)).toBeLessThanOrEqual(80);
  });

  it('supports codex.compact, empty defaultPadding/defaultSeparator, bold=false opt-out, bg/hyphen ANSI colors, and justify=end previews', () => {
    const line: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: '1',
          widgetType: 'harness',
          text: 'CDX',
          fg: 'bright-green',
          bg: 'bgRed',
          bold: false,
          priority: 95,
        }),
        createWidgetSegment({
          id: '2',
          widgetType: 'model',
          text: 'GPT-6.2-Sol',
          fg: '#abc',
          priority: 90,
        }),
      ],
    };

    // 1. Compact mode omits implicit separators and pill padding, reducing node count
    const normalTree = renderCodexUiTree([line], { ...baseConfig, globalBold: true }, status);
    const compactTree = renderCodexUiTree(
      [line],
      { ...baseConfig, globalBold: true, codex: { mode: 'mcp', compact: true } },
      status,
    );
    assertValidCodexTree(normalTree);
    assertValidCodexTree(compactTree);
    const normalJson = JSON.stringify(normalTree);
    const compactJson = JSON.stringify(compactTree);
    expect(normalJson).toContain('│');
    expect(compactJson).not.toContain('│');
    expect(measureCodexUiTree(compactTree).nodeCount).toBeLessThan(
      measureCodexUiTree(normalTree).nodeCount,
    );
    // Color normalization (`bgRed` -> `red`, `bright-green` -> hex, `#abc` -> `#aabbcc`)
    expect(compactJson).toContain('"background":"red"');
    expect(compactJson).toContain('"color":"#4ade80"');
    expect(compactJson).toContain('"color":"#aabbcc"');
    // Explicit bold: false on segment 1 must NOT be overridden by globalBold: true
    expect(compactJson).not.toContain('"color":"#4ade80","weight":"bold"');
    // Segment 2 has bold: undefined -> inherits globalBold: true
    expect(compactJson).toContain('"color":"#aabbcc","weight":"bold"');

    // 2. Empty defaultPadding and whitespace/empty defaultSeparator are respected
    const bareTree = renderCodexUiTree(
      [line],
      { ...baseConfig, defaultPadding: '', defaultSeparator: '' },
      status,
    );
    assertValidCodexTree(bareTree);
    expect(JSON.stringify(bareTree)).not.toContain('│');
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(bareTree, 60))).toBe('CDX GPT-6.2-Sol');

    // 3. Leading flex produces justify="end" and right-aligns in renderCodexTreePreviewAnsi
    const rightLine: RenderedLine = {
      segments: [
        createFlexSegment('f0'),
        createWidgetSegment({ id: 'r1', widgetType: 'session-cost', text: '$0.25', priority: 80 }),
      ],
    };
    const rightTree = renderCodexUiTree([rightLine], baseConfig, status);
    assertValidCodexTree(rightTree);
    expect(rightTree && typeof rightTree === 'object' && rightTree.type === 'row').toBe(true);
    if (rightTree && typeof rightTree === 'object' && rightTree.type === 'row') {
      expect(rightTree.props.justify).toBe('end');
    }
    const rightPreview = stripAnsiCodes(renderCodexTreePreviewAnsi(rightTree, 20));
    expect(displayWidth(rightPreview)).toBe(20);
    expect(rightPreview.endsWith('$0.25')).toBe(true);
    expect(rightPreview.startsWith(' ')).toBe(true);

    // 4. Multi-line vertical stacking via `col` when maxLines allows > 1 line
    const twoLines: RenderedLine[] = [
      { segments: [createWidgetSegment({ id: 'l1', widgetType: 'model', text: 'GPT-6.2-Sol' })] },
      { segments: [createWidgetSegment({ id: 'l2', widgetType: 'git-branch', text: 'main' })] },
    ];
    const stackedTree = renderCodexUiTree(twoLines, { ...baseConfig, maxLines: 2 }, status);
    assertValidCodexTree(stackedTree);
    expect(stackedTree && typeof stackedTree === 'object' && stackedTree.type === 'col').toBe(true);
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(stackedTree, 80))).toBe('GPT-6.2-Sol\nmain');
  });

  it('preserves spacing for merged widgets via row gap=1 (merge) vs gap=0 (merge-no-pad) without bare ASCII space row children', () => {
    const assertNoBareSpaceRowChild = (node: CodexUiTree): void => {
      if (!node || typeof node === 'string') return;
      if (node.type === 'col') {
        expect(typeof node.props.gap).toBe('number');
        expect(Number.isInteger(node.props.gap)).toBe(true);
        expect(node.props.gap).toBeGreaterThanOrEqual(0);
        // Codex `ColProps` ONLY accepts `gap` (no `background`, `wrap`, or `justify`).
        expect('background' in node.props).toBe(false);
        expect('wrap' in node.props).toBe(false);
        expect('justify' in node.props).toBe(false);
      }

      if (node.type === 'row') {
        for (const child of node.children) {
          if (typeof child === 'string') {
            expect(/^[ \t\n]*$/.test(child)).toBe(false);
          }
        }
      }
      for (const child of node.children) {
        assertNoBareSpaceRowChild(child);
      }
    };

    const mergedLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'len',
            widgetType: 'context-length',
            text: '0/1M',
            fg: 'widgets.context',
            mergeWithNext: true,
            mergeNoPad: false,
            priority: 75,
          }),
          createWidgetSegment({
            id: 'pct',
            widgetType: 'context-percentage',
            text: '0%',
            fg: 'widgets.context',
            priority: 85,
          }),
        ],
      },
    ];

    // 1. Powerline arrow mode: padded outer row (U+00A0) wrapping inner gap=1 row for merged widgets
    const plConfig = {
      ...baseConfig,
      powerline: {
        ...baseConfig.powerline,
        enabled: true,
        style: 'arrow' as const,
        startCap: '\uE0B2',
        endCap: '\uE0B0',
      },
    };
    const plTree = renderCodexUiTree(mergedLines, plConfig, status);
    assertValidCodexTree(plTree);
    assertNoBareSpaceRowChild(plTree);
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(plTree, 80))).toBe('\uE0B2 0/1M 0% \uE0B0');

    // 2. Compact Powerline mode (no outer pill padding): single pill row uses gap=1 directly
    const compactPlTree = renderCodexUiTree(
      mergedLines,
      { ...plConfig, codex: { mode: 'mcp', compact: true } },
      status,
    );
    assertValidCodexTree(compactPlTree);
    assertNoBareSpaceRowChild(compactPlTree);
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(compactPlTree, 80))).toBe(
      '\uE0B20/1M 0%\uE0B0',
    );

    // 3. Plain non-Powerline mode: merged row uses gap=1 directly
    const plainTree = renderCodexUiTree(mergedLines, baseConfig, status);
    assertValidCodexTree(plainTree);
    assertNoBareSpaceRowChild(plainTree);
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(plainTree, 80))).toBe('0/1M 0%');

    // 4. merge-no-pad joins tightly with gap=0
    const tightLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'len',
            widgetType: 'context-length',
            text: '0/1M',
            fg: 'widgets.context',
            mergeWithNext: true,
            mergeNoPad: true,
            priority: 75,
          }),
          createWidgetSegment({
            id: 'pct',
            widgetType: 'context-percentage',
            text: '0%',
            fg: 'widgets.context',
            priority: 85,
          }),
        ],
      },
    ];
    const tightTree = renderCodexUiTree(tightLines, plConfig, status);
    assertValidCodexTree(tightTree);
    assertNoBareSpaceRowChild(tightTree);
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(tightTree, 80))).toBe('\uE0B2 0/1M0% \uE0B0');

    // 5. Mixed merge + merge-no-pad in a 3-widget run (`A merge B merge-no-pad C` -> `A BC`)
    const mixedLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'a',
            widgetType: 'custom-text',
            text: 'A',
            mergeWithNext: true,
            mergeNoPad: false,
          }),
          createWidgetSegment({
            id: 'b',
            widgetType: 'custom-text',
            text: 'B',
            mergeWithNext: true,
            mergeNoPad: true,
          }),
          createWidgetSegment({
            id: 'c',
            widgetType: 'custom-text',
            text: 'C',
          }),
        ],
      },
    ];
    const mixedTree = renderCodexUiTree(mixedLines, plConfig, status);
    assertValidCodexTree(mixedTree);
    assertNoBareSpaceRowChild(mixedTree);
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(mixedTree, 80))).toBe('\uE0B2 A BC \uE0B0');

    // 6. Preview renderer mirrors Codex 0.173+ by dropping standalone bare `' '` children in rows
    const bareSpaceRow: CodexUiTree = {
      type: 'row',
      props: { gap: 0, wrap: 'nowrap' },
      children: [' ', '0/1M', ' ', '0%', ' '],
    };
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(bareSpaceRow, 80))).toBe('0/1M0%');
  });

  it('samples per-widget and whole-line OKLab gradient hex colors across pills while staying <= 256 nodes', () => {
    // 1. Per-widget gradients (preset, dash-hex, comma-hex, and invalid fallback)
    const perWidgetLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'g1',
            widgetType: 'model',
            text: 'Aurora',
            fg: 'gradient:aurora',
            priority: 90,
          }),
          createWidgetSegment({
            id: 'g2',
            widgetType: 'cwd',
            text: 'DashHex',
            fg: 'gradient:ff0000-00ff00',
            priority: 85,
          }),
          createWidgetSegment({
            id: 'g3',
            widgetType: 'git-branch',
            text: 'CommaHex',
            fg: 'gradient:hex:#38bdf8,#f472b6',
            priority: 80,
          }),
          createWidgetSegment({
            id: 'g4',
            widgetType: 'custom-text',
            text: 'BadGrad',
            fg: 'gradient:doesnotexist',
            priority: 75,
          }),
        ],
      },
    ];
    const perWidgetTree = renderCodexUiTree(perWidgetLines, baseConfig, status);
    expect(perWidgetTree).not.toBeNull();
    assertValidCodexTree(perWidgetTree);
    const perWidgetJson = JSON.stringify(perWidgetTree);
    expect(perWidgetJson).toContain(
      `"color":"${sampleGradientStopColor('gradient:aurora', 0.35)}"`,
    );
    expect(perWidgetJson).toContain(
      `"color":"${sampleGradientStopColor('gradient:ff0000-00ff00', 0.35)}"`,
    );
    expect(perWidgetJson).toContain(
      `"color":"${sampleGradientStopColor('gradient:hex:#38bdf8,#f472b6', 0.35)}"`,
    );
    expect(perWidgetJson).not.toContain('gradient:');

    // 2. Whole-line globalFg gradient sweeps sampled #rrggbb across pills (including across flex groups)
    //    while protecting self-colored badges and explicit per-widget gradient overrides.
    const sweepLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'p0',
            widgetType: 'harness',
            text: 'CDX',
            fg: '#181825',
            bg: '#a6e3a1',
            bold: true,
            priority: 95,
          }),
          createWidgetSegment({
            id: 'p1',
            widgetType: 'model',
            text: 'Model',
            fg: 'widgets.model',
            priority: 90,
          }),
          createFlexSegment('f1'),
          createWidgetSegment({
            id: 'p2',
            widgetType: 'cwd',
            text: 'Repo',
            fg: 'widgets.cwd',
            priority: 85,
          }),
          createWidgetSegment({
            id: 'p3',
            widgetType: 'session-cost',
            text: '$0.25',
            fg: 'widgets.cost',
            priority: 80,
          }),
        ],
      },
    ];
    const plSweepConfig = {
      ...baseConfig,
      globalFg: 'gradient:ff0000-0000ff',
      powerline: {
        ...baseConfig.powerline,
        enabled: true,
        style: 'arrow' as const,
        startCap: '\uE0B2',
        endCap: '\uE0B0',
      },
    };
    const sweepTree = renderCodexUiTree(
      sweepLines,
      plSweepConfig,
      getMockStatusContext('codex', { terminalWidth: 140 }),
    );
    expect(sweepTree).not.toBeNull();
    assertValidCodexTree(sweepTree);

    const sweepJson = JSON.stringify(sweepTree);
    // Protected harness badge retains dark #181825 fg on #a6e3a1 bg
    expect(sweepJson).toContain('"background":"#a6e3a1"');
    expect(sweepJson).toContain('"color":"#181825"');
    // Pills 1, 2, 3 out of 4 pills sample t = 1/3, 2/3, 1.0 along OKLab #ff0000 -> #0000ff
    const c1 = sampleGradientStopColor('gradient:ff0000-0000ff', 1 / 3)!;
    const c2 = sampleGradientStopColor('gradient:ff0000-0000ff', 2 / 3)!;
    const c3 = sampleGradientStopColor('gradient:ff0000-0000ff', 1)!;
    expect(new Set([c1, c2, c3]).size).toBe(3);
    expect(sweepJson).toContain(`"color":"${c1}"`);
    expect(sweepJson).toContain(`"color":"${c2}"`);
    expect(sweepJson).toContain(`"color":"${c3}"`);

    // colorLevel === 'none' strips all gradient colors cleanly
    const noColorSweep = renderCodexUiTree(
      sweepLines,
      { ...plSweepConfig, colorLevel: 'none' },
      status,
    );
    assertValidCodexTree(noColorSweep);
    expect(JSON.stringify(noColorSweep)).not.toContain('"color":');

    // 3. Stress test: 160 widgets with whole-line gradient + Powerline arrows stays strictly <= 256 nodes
    const manyGradientSegs = Array.from({ length: 160 }, (_, idx) =>
      createWidgetSegment({
        id: `mg-${idx}`,
        widgetType: 'custom-text',
        text: `P${idx}`,
        priority: idx === 0 ? 100 : 10,
      }),
    );
    const stressTree = renderCodexUiTree(
      [{ segments: manyGradientSegs }],
      { ...plSweepConfig, truncateMode: 'none' },
      getMockStatusContext('codex', { terminalWidth: 400 }),
    );
    expect(stressTree).not.toBeNull();
    assertValidCodexTree(stressTree);
    expect(measureCodexUiTree(stressTree).nodeCount).toBeLessThanOrEqual(CODEX_LIMITS.MAX_NODES);
    expect(JSON.stringify(stressTree)).toContain('P0');
  });

  it("splits dim: 'parens' into muted CodexTextElement children and falls back to single nodes near the 256-node budget", () => {
    const collectTextNodes = (node: CodexUiTree): CodexTextElement[] => {
      if (!node || typeof node === 'string') return [];
      const found: CodexTextElement[] = node.type === 'text' ? [node] : [];
      for (const child of node.children) {
        found.push(...collectTextNodes(child));
      }
      return found;
    };

    // 1. Mixed outer + parenthesized text with bold: outer stays bold + fg, paren child is muted + normal weight
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'm1',
            widgetType: 'model',
            text: 'GPT-6.2-Sol (xhigh) ok',
            fg: 'widgets.model',
            bold: true,
            dim: 'parens',
            priority: 95,
          }),
          createWidgetSegment({
            id: 'm2',
            widgetType: 'custom-text',
            text: 'NoParens',
            fg: 'widgets.cwd',
            dim: 'parens',
            priority: 90,
          }),
          createWidgetSegment({
            id: 'm3',
            widgetType: 'custom-text',
            text: '(only)',
            fg: 'widgets.git',
            dim: 'parens',
            priority: 85,
          }),
        ],
      },
    ];

    const tree = renderCodexUiTree(lines, baseConfig, status);
    expect(tree).not.toBeNull();
    assertValidCodexTree(tree);

    const textNodes = collectTextNodes(tree);
    // Find outer model text node
    const modelOuter = textNodes.find(
      (n) => n.children.includes('GPT-6.2-Sol ') && n.children.includes(' ok'),
    );
    expect(modelOuter).toBeDefined();
    expect(modelOuter?.props?.color).toBe('#b4befe');
    expect(modelOuter?.props?.weight).toBe('bold');
    // Nested paren child has muted color (#a6adc8 in catppuccin-mocha) and normal weight
    expect(modelOuter?.children).toContainEqual({
      type: 'text',
      props: { color: '#a6adc8', weight: 'normal' },
      children: ['(xhigh)'],
    });

    // No-paren segment keeps its normal fg color (#99c0fb), NOT muted
    const noParenNode = textNodes.find((n) => n.children.includes('NoParens'));
    expect(noParenNode?.props?.color).toBe('#99c0fb');

    // Entirely parenthesized segment renders directly as muted single text node
    const onlyParenNode = textNodes.find((n) => n.children.includes('(only)'));
    expect(onlyParenNode?.props?.color).toBe('#a6adc8');

    // Preview preserves exact visible string
    const previewPlain = stripAnsiCodes(renderCodexTreePreviewAnsi(tree, 100));
    expect(previewPlain).toBe('GPT-6.2-Sol (xhigh) ok │ NoParens │ (only)');

    // 2. Budget fallback: 70 `dim: 'parens'` widgets without separators:
    //    - With paren splitting: 1 root + 70 * 4 = 281 nodes (> 256)
    //    - Collapsed fallback: 1 root + 70 * 2 = 141 nodes (<= 256) -> ALL 70 widgets survive!
    const seventyParenWidgets = Array.from({ length: 70 }, (_, idx) =>
      createWidgetSegment({
        id: `dp-${idx}`,
        widgetType: 'custom-text',
        text: `w${idx} (m)`,
        fg: '#cdd6f4',
        dim: 'parens',
        priority: 50,
      }),
    );
    const budgetTree = renderCodexUiTree(
      [{ segments: seventyParenWidgets }],
      {
        ...baseConfig,
        defaultSeparator: '',
        truncateMode: 'none',
        powerline: { ...baseConfig.powerline, enabled: false },
      },
      getMockStatusContext('codex', { terminalWidth: 1000 }),
    );
    expect(budgetTree).not.toBeNull();
    assertValidCodexTree(budgetTree);
    const budgetMetrics = measureCodexUiTree(budgetTree);
    expect(budgetMetrics.nodeCount).toBeLessThanOrEqual(CODEX_LIMITS.MAX_NODES);
    const budgetJson = JSON.stringify(budgetTree);
    expect(budgetJson).toContain('w0 (m)');
    expect(budgetJson).toContain('w69 (m)');
    // Single-node fallback does not emit split muted children
    expect(budgetJson).not.toContain('"#a6adc8"');
  });

  it('respects defaultPaddingSide (both, left, right) on Codex Powerline and explicit-bg pills while preserving NBSP invariants', () => {
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: '1',
            widgetType: 'model',
            text: 'Opus',
            fg: 'widgets.model',
            priority: 90,
          }),
          createWidgetSegment({
            id: '2',
            widgetType: 'session-cost',
            text: '$0.10',
            fg: 'widgets.cost',
            priority: 80,
          }),
        ],
      },
    ];

    const flatPl = {
      ...baseConfig,
      powerline: {
        ...baseConfig.powerline,
        enabled: true,
        style: 'none' as const,
        startCap: '',
        endCap: '',
      },
    };

    const bothTree = renderCodexUiTree(
      lines,
      { ...flatPl, defaultPadding: ' ', defaultPaddingSide: 'both' },
      status,
    );
    const leftTree = renderCodexUiTree(
      lines,
      { ...flatPl, defaultPadding: ' ', defaultPaddingSide: 'left' },
      status,
    );
    const rightTree = renderCodexUiTree(
      lines,
      { ...flatPl, defaultPadding: ' ', defaultPaddingSide: 'right' },
      status,
    );

    assertValidCodexTree(bothTree);
    assertValidCodexTree(leftTree);
    assertValidCodexTree(rightTree);

    // Check NBSP children on pill 0
    if (bothTree && typeof bothTree === 'object' && bothTree.type === 'row') {
      const p0 = bothTree.children[0];
      expect(p0 && typeof p0 === 'object' && p0.type === 'row').toBe(true);
      if (p0 && typeof p0 === 'object' && p0.type === 'row') {
        expect(p0.children[0]).toBe('\u00A0');
        expect(p0.children[p0.children.length - 1]).toBe('\u00A0');
      }
    }
    if (leftTree && typeof leftTree === 'object' && leftTree.type === 'row') {
      const p0 = leftTree.children[0];
      expect(p0 && typeof p0 === 'object' && p0.type === 'row').toBe(true);
      if (p0 && typeof p0 === 'object' && p0.type === 'row') {
        expect(p0.children[0]).toBe('\u00A0');
        expect(p0.children[p0.children.length - 1]).not.toBe('\u00A0');
      }
    }
    if (rightTree && typeof rightTree === 'object' && rightTree.type === 'row') {
      const p0 = rightTree.children[0];
      expect(p0 && typeof p0 === 'object' && p0.type === 'row').toBe(true);
      if (p0 && typeof p0 === 'object' && p0.type === 'row') {
        expect(p0.children[0]).not.toBe('\u00A0');
        expect(p0.children[p0.children.length - 1]).toBe('\u00A0');
      }
    }

    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(bothTree, 80))).toBe(' Opus  $0.10 ');
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(leftTree, 80))).toBe(' Opus $0.10');
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(rightTree, 80))).toBe('Opus $0.10 ');
    expect(measureCodexUiTreeWidth(leftTree)).toBe(measureCodexUiTreeWidth(bothTree) - 2);
    expect(measureCodexUiTreeWidth(rightTree)).toBe(measureCodexUiTreeWidth(bothTree) - 2);
  });

  it('prepends protected [! config error] warning badge onto Codex UI Tree when configWarnings is non-empty', () => {
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'm1',
            widgetType: 'model',
            text: 'GPT-6.2-Sol',
            fg: 'widgets.model',
            priority: 90,
          }),
        ],
      },
    ];
    const tree = renderCodexUiTree(lines, { ...baseConfig, globalFg: 'gradient:aurora' }, status, {
      configWarnings: ['Broken settings.json'],
    });
    expect(tree).not.toBeNull();
    assertValidCodexTree(tree);
    const json = JSON.stringify(tree);
    expect(json).toContain('[! config error]');
    // Warning row uses danger hex (#f79db5 in catppuccin-mocha) and dark #1e1e2e fg (protected from gradient)
    expect(json).toContain('"background":"#f79db5"');
    expect(json).toContain('"color":"#1e1e2e"');
  });

  it('stacks multi-line Codex layouts in a col container with independent per-line flex alignment and width fitting', () => {
    const twoFlexLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'l1-model',
            widgetType: 'model',
            text: 'GPT-6.2-Sol (xhigh)',
            fg: 'widgets.model',
            priority: 92,
          }),
          createWidgetSegment({
            id: 'l1-ctx',
            widgetType: 'context-length',
            text: '0/1M',
            fg: 'muted',
            mergeWithNext: true,
            priority: 75,
          }),
          createWidgetSegment({
            id: 'l1-pct',
            widgetType: 'context-percentage',
            text: '0%',
            fg: 'muted',
            priority: 85,
          }),
          createWidgetSegment({
            id: 'l1-cache',
            widgetType: 'cache-rate',
            text: '0%',
            fg: 'muted',
            priority: 54,
          }),
          createWidgetSegment({
            id: 'l1-speed',
            widgetType: 'token-speed',
            text: '0.0 t/s',
            fg: 'muted',
            priority: 58,
          }),
          createFlexSegment('l1-flex-1'),
          createWidgetSegment({
            id: 'l1-cwd',
            widgetType: 'cwd',
            text: 'xstatusline',
            fg: 'widgets.cwd',
            priority: 88,
          }),
          createWidgetSegment({
            id: 'l1-branch',
            widgetType: 'git-branch',
            text: 'main',
            fg: 'widgets.gitBranch',
            priority: 84,
          }),
          createFlexSegment('l1-flex-2'),
          createWidgetSegment({
            id: 'l1-5h',
            widgetType: 'rate-limit-5h',
            text: '5h 24% (1h33m)',
            fg: 'widgets.quota',
            priority: 80,
          }),
          createWidgetSegment({
            id: 'l1-7d',
            widgetType: 'rate-limit-weekly',
            text: '7d 33% (2d23h)',
            fg: 'widgets.quota',
            priority: 62,
          }),
        ],
      },
      {
        segments: [
          createWidgetSegment({
            id: 'l2-harness',
            widgetType: 'harness',
            text: 'Codex',
            fg: 'widgets.harness',
            bold: false,
            priority: 95,
          }),
          createFlexSegment('l2-flex-1'),
          createWidgetSegment({
            id: 'l2-clock',
            widgetType: 'session-clock',
            text: '0s',
            fg: 'muted',
            bold: false,
            priority: 45,
          }),
          createWidgetSegment({
            id: 'l2-turns',
            widgetType: 'turn-count',
            text: '0 turns',
            fg: 'muted',
            bold: false,
            priority: 38,
          }),
          createWidgetSegment({
            id: 'l2-tot',
            widgetType: 'tokens-total',
            text: 'tot 0',
            fg: 'widgets.session',
            bold: false,
            priority: 50,
          }),
          createFlexSegment('l2-flex-2'),
          createWidgetSegment({
            id: 'l2-sid',
            widgetType: 'session-id',
            text: '019a1234-5678-7a',
            fg: 'widgets.session',
            bold: false,
            priority: 20,
          }),
          createWidgetSegment({
            id: 'l2-ver',
            widgetType: 'version',
            text: 'v0.174.0',
            fg: '#6ee7a8',
            bold: false,
            priority: 25,
          }),
        ],
      },
    ];

    const multiLineConfig = { ...baseConfig, maxLines: undefined };
    const wideStatus = { ...status, terminal: { ...status.terminal, width: 135 } };
    const tree = renderCodexUiTree(twoFlexLines, multiLineConfig, wideStatus);
    expect(tree).not.toBeNull();
    assertValidCodexTree(tree);
    expect(tree && typeof tree === 'object' && tree.type === 'col').toBe(true);
    if (tree && typeof tree === 'object' && tree.type === 'col') {
      expect(tree.props.gap).toBe(0);
      expect(tree.children).toHaveLength(2);
      for (const child of tree.children) {
        expect(child && typeof child === 'object' && child.type === 'row').toBe(true);
        if (child && typeof child === 'object' && child.type === 'row') {
          expect(child.props.justify).toBe('between');
        }
      }
    }

    const previewLines = stripAnsiCodes(renderCodexTreePreviewAnsi(tree, 135)).split('\n');
    expect(previewLines).toHaveLength(2);
    expect(displayWidth(previewLines[0])).toBe(135);
    expect(displayWidth(previewLines[1])).toBe(135);
    expect(previewLines[0]).toContain('GPT-6.2-Sol (xhigh)');
    expect(previewLines[0]).toContain('7d 33% (2d23h)');
    expect(previewLines[1]).toContain('Codex');
    expect(previewLines[1]).toContain('0s │ 0 turns │ tot 0');
    expect(previewLines[1]).toContain('019a1234-5678-7a │ v0.174.0');

    // Narrow width: Line 1 drops its own low-priority pills while Line 2 stays completely intact!
    const narrowStatus = { ...status, terminal: { ...status.terminal, width: 85 } };
    const narrowTree = renderCodexUiTree(twoFlexLines, multiLineConfig, narrowStatus);
    assertValidCodexTree(narrowTree);
    expect(measureCodexUiTreeWidth(narrowTree)).toBeLessThanOrEqual(85);
    const narrowPreviewLines = stripAnsiCodes(renderCodexTreePreviewAnsi(narrowTree, 85)).split(
      '\n',
    );
    expect(narrowPreviewLines).toHaveLength(2);
    expect(displayWidth(narrowPreviewLines[0])).toBeLessThanOrEqual(85);
    expect(displayWidth(narrowPreviewLines[1])).toBe(85);
    expect(narrowPreviewLines[0]).not.toContain('0.0 t/s');
    expect(narrowPreviewLines[1]).toContain('0s │ 0 turns │ tot 0');
    expect(narrowPreviewLines[1]).toContain('019a1234-5678-7a │ v0.174.0');

    // maxLines: 1 or empty second line unwraps to a direct `row` without a `col` container
    const singleLineTree = renderCodexUiTree(
      twoFlexLines,
      { ...baseConfig, maxLines: 1 },
      wideStatus,
    );
    assertValidCodexTree(singleLineTree);
    expect(singleLineTree && typeof singleLineTree === 'object' && singleLineTree.type).toBe('row');

    const emptySecondLineTree = renderCodexUiTree(
      [twoFlexLines[0], { segments: [] }],
      multiLineConfig,
      wideStatus,
    );
    assertValidCodexTree(emptySecondLineTree);
    expect(
      emptySecondLineTree && typeof emptySecondLineTree === 'object' && emptySecondLineTree.type,
    ).toBe('row');
  });

  it('handles multi-line Codex edge cases: maxItems across lines, bare-string wrapping, continueThemeAcrossLines, node-limit drops, and col gap preview', () => {
    const twoLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({ id: 'a1', widgetType: 'model', text: 'ModelA', priority: 90 }),
          createWidgetSegment({ id: 'a2', widgetType: 'cache-rate', text: 'CacheA', priority: 30 }),
        ],
      },
      {
        segments: [
          createWidgetSegment({ id: 'b1', widgetType: 'harness', text: 'Codex', priority: 95 }),
          createWidgetSegment({ id: 'b2', widgetType: 'version', text: 'v0.174.0', priority: 20 }),
        ],
      },
    ];

    // 1. `codex.maxItems` keeps top-N across all lines and unwraps `col` if only 1 line survives
    const capped2 = renderCodexUiTree(
      twoLines,
      { ...baseConfig, maxLines: 2, codex: { mode: 'mcp', maxItems: 2, compact: false } },
      status,
    );
    assertValidCodexTree(capped2);
    expect(capped2 && typeof capped2 === 'object' && capped2.type).toBe('col');
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(capped2, 80))).toBe('ModelA\nCodex');

    const capped1 = renderCodexUiTree(
      twoLines,
      { ...baseConfig, maxLines: 2, codex: { mode: 'mcp', maxItems: 1, compact: false } },
      status,
    );
    assertValidCodexTree(capped1);
    expect(capped1 && typeof capped1 === 'object' && capped1.type).toBe('row');
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(capped1, 80))).toBe('Codex');

    // 2. Ultra-narrow width bare-string failsafe wraps strings in `text` inside `col` so lines stay separate
    const ultraNarrowStatus = { ...status, terminal: { ...status.terminal, width: 10 } };
    const ultraNarrowLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'u1',
            widgetType: 'model',
            text: 'VeryLongModelNameHere',
            priority: 90,
          }),
        ],
      },
      {
        segments: [
          createWidgetSegment({
            id: 'u2',
            widgetType: 'session-name',
            text: 'VeryLongSessionTitle',
            priority: 80,
          }),
        ],
      },
    ];
    const ultraNarrowTree = renderCodexUiTree(
      ultraNarrowLines,
      {
        ...baseConfig,
        maxLines: 2,
        powerline: { ...baseConfig.powerline, enabled: true, style: 'arrow' },
      },
      ultraNarrowStatus,
    );
    assertValidCodexTree(ultraNarrowTree);
    expect(measureCodexUiTreeWidth(ultraNarrowTree)).toBeLessThanOrEqual(10);
    expect(ultraNarrowTree && typeof ultraNarrowTree === 'object' && ultraNarrowTree.type).toBe(
      'col',
    );
    if (ultraNarrowTree && typeof ultraNarrowTree === 'object' && ultraNarrowTree.type === 'col') {
      expect(ultraNarrowTree.children).toHaveLength(2);
      for (const child of ultraNarrowTree.children) {
        expect(typeof child).not.toBe('string');
      }
    }
    const ultraPreviewLines = stripAnsiCodes(renderCodexTreePreviewAnsi(ultraNarrowTree, 10)).split(
      '\n',
    );
    expect(ultraPreviewLines).toHaveLength(2);
    expect(displayWidth(ultraPreviewLines[0])).toBeLessThanOrEqual(10);
    expect(displayWidth(ultraPreviewLines[1])).toBeLessThanOrEqual(10);

    // 3. Unstyled (`colorLevel: 'none'`, `globalBold: false`) flex row wraps bare strings in `text`
    // so Codex's `justify: 'between'` never merges adjacent bare strings into a single item.
    const unstyledFlexTree = renderCodexUiTree(
      [
        {
          segments: [
            createWidgetSegment({ id: 'uf1', widgetType: 'harness', text: 'Codex', priority: 90 }),
            createFlexSegment('uf-flex'),
            createWidgetSegment({ id: 'uf2', widgetType: 'version', text: 'v0.174', priority: 80 }),
          ],
        },
      ],
      { ...baseConfig, colorLevel: 'none', globalBold: false },
      status,
    );
    assertValidCodexTree(unstyledFlexTree);
    if (
      unstyledFlexTree &&
      typeof unstyledFlexTree === 'object' &&
      unstyledFlexTree.type === 'row'
    ) {
      expect(unstyledFlexTree.props.justify).toBe('between');
      expect(unstyledFlexTree.children).toHaveLength(2);
      expect(typeof unstyledFlexTree.children[0]).not.toBe('string');
      expect(typeof unstyledFlexTree.children[1]).not.toBe('string');
    }

    // 4. `powerline.continueThemeAcrossLines` advances segment background palette across lines
    const plLines: RenderedLine[] = [
      { segments: [createWidgetSegment({ id: 'p1', widgetType: 'model', text: 'M1' })] },
      { segments: [createWidgetSegment({ id: 'p2', widgetType: 'git-branch', text: 'B1' })] },
    ];
    const plResetTree = renderCodexUiTree(
      plLines,
      {
        ...baseConfig,
        maxLines: 2,
        powerline: {
          ...baseConfig.powerline,
          enabled: true,
          style: 'none',
          continueThemeAcrossLines: false,
        },
      },
      status,
    );
    const plContinueTree = renderCodexUiTree(
      plLines,
      {
        ...baseConfig,
        maxLines: 2,
        powerline: {
          ...baseConfig.powerline,
          enabled: true,
          style: 'none',
          continueThemeAcrossLines: true,
        },
      },
      status,
    );
    assertValidCodexTree(plResetTree);
    assertValidCodexTree(plContinueTree);
    const getFirstRowBg = (node: CodexElement | null): string | null | undefined => {
      if (!node || typeof node === 'string' || node.type !== 'row') return undefined;
      if (node.props.background) return node.props.background;
      for (const ch of node.children) {
        const bg = getFirstRowBg(ch);
        if (bg) return bg;
      }
      return undefined;
    };
    if (
      plResetTree &&
      typeof plResetTree === 'object' &&
      plResetTree.type === 'col' &&
      plContinueTree &&
      typeof plContinueTree === 'object' &&
      plContinueTree.type === 'col'
    ) {
      expect(getFirstRowBg(plResetTree.children[0])).toBe(getFirstRowBg(plResetTree.children[1]));
      expect(getFirstRowBg(plContinueTree.children[0])).not.toBe(
        getFirstRowBg(plContinueTree.children[1]),
      );
    }

    // 5. Multi-line stress test enforces <= 256 nodes across both lines
    const makeManySegments = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, idx) =>
        createWidgetSegment({
          id: `${prefix}-${idx}`,
          widgetType: 'custom-text',
          text: `${prefix}${idx} (info)`,
          fg: 'accent',
          dim: 'parens',
          priority: 100 - idx,
        }),
      );
    const stressMultiLineTree = renderCodexUiTree(
      [{ segments: makeManySegments('A', 40) }, { segments: makeManySegments('B', 40) }],
      {
        ...baseConfig,
        maxLines: 2,
        truncateMode: 'none',
        powerline: { ...baseConfig.powerline, enabled: true, style: 'arrow' },
      },
      { ...status, terminal: { ...status.terminal, width: 400 } },
    );
    assertValidCodexTree(stressMultiLineTree);
    expect(measureCodexUiTree(stressMultiLineTree).nodeCount).toBeLessThanOrEqual(
      CODEX_LIMITS.MAX_NODES,
    );

    // 6. Preview renderer respects `col` gap > 0 and per-line maxWidth truncation
    const spacedCol: CodexUiTree = {
      type: 'col',
      props: { gap: 1 },
      children: [
        { type: 'row', props: { gap: 1, wrap: 'nowrap' }, children: ['LineOneLongText'] },
        { type: 'row', props: { gap: 1, wrap: 'nowrap' }, children: ['LineTwoLongText'] },
      ],
    };
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(spacedCol, 8, false))).toBe(
      'LineOne…\n\nLineTwo…',
    );
  });

  it('preserves bare-string gaps in unstyled left/right rows and prevents mergeWithNext leaks on item drops', () => {
    const unstyledConfig = {
      ...baseConfig,
      maxLines: 2,
      colorLevel: 'none' as const,
      globalBold: false,
    };

    // 1. Left-aligned row omits `justify` so Codex keeps `gap: 1` between authored bare strings;
    //    right-aligned (`justify: 'end'`) row wraps bare strings in `text` so Codex never merges them.
    const unstyledTwoLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({ id: 'u1', widgetType: 'model', text: 'GPT-6.2-Sol', priority: 90 }),
          createWidgetSegment({ id: 'u2', widgetType: 'git-branch', text: 'main', priority: 80 }),
          createWidgetSegment({ id: 'u3', widgetType: 'cwd', text: 'xstatusline', priority: 70 }),
        ],
      },
      {
        segments: [
          createFlexSegment('uf-lead'),
          createWidgetSegment({ id: 'u4', widgetType: 'harness', text: 'Codex', priority: 85 }),
          createWidgetSegment({ id: 'u5', widgetType: 'version', text: 'v0.174.0', priority: 75 }),
        ],
      },
    ];
    const unstyledTree = renderCodexUiTree(unstyledTwoLines, unstyledConfig, status);
    assertValidCodexTree(unstyledTree);
    expect(unstyledTree && typeof unstyledTree === 'object' && unstyledTree.type === 'col').toBe(
      true,
    );
    if (unstyledTree && typeof unstyledTree === 'object' && unstyledTree.type === 'col') {
      const row1 = unstyledTree.children[0];
      const row2 = unstyledTree.children[1];
      expect(row1 && typeof row1 === 'object' && row1.type === 'row').toBe(true);
      if (row1 && typeof row1 === 'object' && row1.type === 'row') {
        expect(row1.props.justify).toBeUndefined();
      }
      expect(row2 && typeof row2 === 'object' && row2.type === 'row').toBe(true);
      if (row2 && typeof row2 === 'object' && row2.type === 'row') {
        expect(row2.props.justify).toBe('end');
        for (const ch of row2.children) {
          expect(typeof ch).not.toBe('string');
        }
      }
    }
    const previewLines = stripAnsiCodes(renderCodexTreePreviewAnsi(unstyledTree, 50, false)).split(
      '\n',
    );
    expect(previewLines).toHaveLength(2);
    expect(previewLines[0]).toBe('GPT-6.2-Sol │ main │ xstatusline');
    expect(displayWidth(previewLines[1])).toBe(50);
    expect(previewLines[1].endsWith('Codex │ v0.174.0')).toBe(true);

    // 2. Width measurer and preview renderer mirror Codex `RowProps` bare-string grouping:
    //    explicit `justify` merges adjacent bare strings without `gap`; omitted `justify` keeps `gap`.
    const justifiedBareRow: CodexUiTree = {
      type: 'row',
      props: { gap: 1, wrap: 'nowrap', justify: 'start' },
      children: ['A', '│', 'B'],
    };
    const plainBareRow: CodexUiTree = {
      type: 'row',
      props: { gap: 1, wrap: 'nowrap' },
      children: ['A', '│', 'B'],
    };
    expect(measureCodexUiTreeWidth(justifiedBareRow)).toBe(3);
    expect(renderCodexTreePreviewAnsi(justifiedBareRow, 20, false)).toBe('A│B');
    expect(measureCodexUiTreeWidth(plainBareRow)).toBe(5);
    expect(renderCodexTreePreviewAnsi(plainBareRow, 20, false)).toBe('A │ B');

    // 3. Dropping the right-hand partner of a `mergeWithNext` widget via `codex.maxItems`
    //    must clear the stale merge flag rather than merging into the next unrelated widget.
    const mergeDropLine: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: 'm1',
            widgetType: 'context-length',
            text: '0/1M',
            mergeWithNext: true,
            mergeNoPad: true,
            priority: 90,
          }),
          createWidgetSegment({
            id: 'm2',
            widgetType: 'context-percentage',
            text: '0%',
            priority: 10,
          }),
          createWidgetSegment({
            id: 'm3',
            widgetType: 'git-branch',
            text: 'main',
            priority: 80,
          }),
        ],
      },
    ];
    const prunedTree = renderCodexUiTree(
      mergeDropLine,
      { ...baseConfig, codex: { mode: 'mcp', maxItems: 2, compact: false } },
      status,
    );
    assertValidCodexTree(prunedTree);
    expect(stripAnsiCodes(renderCodexTreePreviewAnsi(prunedTree, 60))).toBe('0/1M │ main');
  });
});

describe('Codex MCP Server (JSON-RPC 2.0 stdio)', () => {
  const config = resolveConfigForHarness(createDefaultConfig(), 'codex');

  const renderFromRawState = (rawState: unknown): CodexUiTree => {
    const status = parsePayload(rawState, { harness: 'codex' });
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: '1',
            widgetType: 'harness',
            text: 'CDX',
            fg: '#1e1e2e',
            bg: '#a6e3a1',
            bold: true,
            priority: 95,
          }),
          createWidgetSegment({
            id: '2',
            widgetType: 'model',
            text: status.model?.displayName ?? 'Codex',
            fg: 'status-model',
            priority: 90,
          }),
        ],
      },
    ];
    return renderCodexUiTree(lines, config, status);
  };

  it('completes full Codex 0.173 MCP protocol roundtrip over stdio streams', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let rawOut = '';
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => {
      rawOut += chunk;
    });

    const server = startCodexMcpServer(renderFromRawState, { input, output });

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: CODEX_TOOL_NAME } },
      { jsonrpc: '2.0', id: 5, method: 'resources/list' },
      { jsonrpc: '2.0', id: 6, method: 'resources/templates/list' },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'resources/read',
        params: {
          uri: CODEX_RESOURCE_URI,
          _meta: {
            [CODEX_STATE_META_KEY]: CODEX_STATE_FIXTURE,
          },
        },
      },
    ];

    for (const req of requests) {
      input.write(`${JSON.stringify(req)}\n`);
    }
    input.end();
    await server.closed;

    const responses = rawOut
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);

    // 7 requests + 1 notification (notifications/initialized produces NO response)
    expect(responses).toHaveLength(7);

    const byId = new Map(responses.map((r) => [r.id, r]));

    // initialize
    expect(byId.get(1)?.result).toMatchObject({
      protocolVersion: CODEX_PROTOCOL_VERSION,
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'xstatusline' },
    });

    // ping
    expect(byId.get(2)?.result).toEqual({});

    // tools/list: exactly one statusline entrypoint
    const toolsResult = byId.get(3)?.result as {
      tools: Array<{
        name: string;
        _meta: { 'openai/ui': { entrypoints: Array<{ type: string; resourceUri: string }> } };
      }>;
    };
    expect(toolsResult.tools).toHaveLength(1);
    expect(toolsResult.tools[0].name).toBe(CODEX_TOOL_NAME);
    expect(toolsResult.tools[0]._meta['openai/ui'].entrypoints).toEqual([
      { type: 'statusline', resourceUri: CODEX_RESOURCE_URI },
    ]);

    // tools/call
    const callResult = byId.get(4)?.result as { content: Array<{ type: string; text: string }> };
    expect(callResult.content[0].text).toContain(CODEX_RESOURCE_URI);

    // resources/list & resources/templates/list
    expect(byId.get(5)?.result).toEqual({
      resources: [{ name: 'footer', uri: CODEX_RESOURCE_URI, mimeType: 'application/json' }],
    });
    expect(byId.get(6)?.result).toEqual({ resourceTemplates: [] });

    // resources/read
    const readResult = byId.get(7)?.result as {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    };
    expect(readResult.contents).toHaveLength(1);
    expect(readResult.contents[0].uri).toBe(CODEX_RESOURCE_URI);
    expect(readResult.contents[0].mimeType).toBe('application/json');

    const uiTree = JSON.parse(readResult.contents[0].text) as CodexUiTree;
    assertValidCodexTree(uiTree);
    expect(readResult.contents[0].text).toContain('GPT-6.2-Sol');
  });

  it('guards resources/read with strict internal timeout and error fallback so polling never stops', async () => {
    let mode: 'ok' | 'slow' | 'throw' = 'ok';
    const handler = createCodexMcpHandler(
      async () => {
        if (mode === 'slow') {
          await new Promise((resolve) => setTimeout(resolve, 400));
          return 'too-late';
        }
        if (mode === 'throw') {
          throw new Error('boom');
        }
        return {
          type: 'row',
          props: { gap: 1 },
          children: ['healthy-tree'],
        };
      },
      { renderTimeoutMs: 80 },
    );

    // 1. Initial successful read populates last-good tree
    const okRes = await handler({
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/read',
      params: { uri: CODEX_RESOURCE_URI },
    });
    expect(okRes?.error).toBeUndefined();
    const okText = (okRes?.result as { contents: Array<{ text: string }> }).contents[0].text;
    expect(okText).toContain('healthy-tree');

    // 2. Slow render hits internal timeout (< 800ms) and falls back to last-good tree without error
    mode = 'slow';
    const started = Date.now();
    const slowRes = await handler({
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/read',
      params: { uri: CODEX_RESOURCE_URI },
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(300);
    expect(slowRes?.error).toBeUndefined();
    const slowText = (slowRes?.result as { contents: Array<{ text: string }> }).contents[0].text;
    expect(slowText).toContain('healthy-tree');

    // 3. Render exception also falls back gracefully without killing Codex polling
    mode = 'throw';
    const errFallbackRes = await handler({
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: CODEX_RESOURCE_URI },
    });
    expect(errFallbackRes?.error).toBeUndefined();

    // 4. Unknown URI and unknown method return proper JSON-RPC errors
    const badUri = await handler({
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/read',
      params: { uri: 'ui://wrong/uri' },
    });
    expect(badUri?.error?.code).toBe(-32602);

    const unknownMethod = await handler({
      jsonrpc: '2.0',
      id: 5,
      method: 'nonexistent/method',
    });
    expect(unknownMethod?.error?.code).toBe(-32601);
  });

  it('returns JSON-RPC parse error on malformed JSON line and continues serving', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let rawOut = '';
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => {
      rawOut += chunk;
    });

    const server = startCodexMcpServer(() => 'ok', { input, output });
    input.write('{malformed json\n');
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' })}\n`);
    input.end();
    await server.closed;

    const responses = rawOut
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(responses).toHaveLength(2);
    expect(responses[0].error?.code).toBe(-32700);
    expect(responses[1].id).toBe(9);
    expect(responses[1].result).toEqual({});
  });

  it('tracks per-thread Codex MCP token throughput deltas with EMA smoothing', async () => {
    const tracker = createCodexSpeedTracker({ alpha: 0.4 });
    const makeSample = (id: string, outTok: number, inTok: number) => ({
      thread: {
        id,
        usage: {
          total: {
            output_tokens: outTok,
            total_input_tokens: inTok,
          },
        },
      },
    });

    // 1. Initial observation establishes baseline -> undefined
    expect(tracker.record(makeSample('thr_1', 1000, 5000), 10_000)).toBeUndefined();

    // 2. +100 output / +400 input over 2000ms => 50 tok/s out, 200 tok/s in, 250 tok/s total
    expect(tracker.record(makeSample('thr_1', 1100, 5400), 12_000)).toEqual({
      outputTokPerSec: 50,
      inputTokPerSec: 200,
      totalTokPerSec: 250,
      source: 'mcp-delta',
    });

    // 3. +200 output / +200 input over 2000ms => inst 100 out -> EMA 0.4*100 + 0.6*50 = 70
    expect(tracker.record(makeSample('thr_1', 1300, 5600), 14_000)).toEqual({
      outputTokPerSec: 70,
      inputTokPerSec: 160,
      totalTokPerSec: 230,
      source: 'mcp-delta',
    });

    // 4. Separate thread is tracked independently
    expect(tracker.record(makeSample('thr_2', 50, 200), 14_500)).toBeUndefined();

    // 5. Idle poll (no new tokens) preserves recent EMA without flickering
    expect(tracker.record(makeSample('thr_1', 1300, 5600), 15_000)?.outputTokPerSec).toBe(70);

    // 6. Stale gap (> 300_000ms) resets baseline cleanly
    expect(tracker.record(makeSample('thr_1', 1400, 5800), 400_000)).toBeUndefined();

    // End-to-end via createCodexMcpRenderFn with token-speed widget
    let clock = 100_000;
    const tmpCfgPath = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-codex-speed-')),
      'settings.json',
    );
    const speedCfg = createDefaultConfig();
    speedCfg.overrides.codex = {
      powerline: { enabled: false },
      maxLines: 1,
      lines: [
        [
          { id: 's1', type: 'token-speed' },
          { id: 'm1', type: 'model' },
        ],
      ],
    };
    fs.writeFileSync(tmpCfgPath, JSON.stringify(speedCfg), 'utf8');

    const renderFn = createCodexMcpRenderFn({
      configPath: tmpCfgPath,
      skipEnrichers: true,
      now: () => clock,
    });

    const state1 = structuredClone(CODEX_STATE_FIXTURE);
    const tree1 = await renderFn(state1);
    expect(JSON.stringify(tree1)).toContain('0.0 tok/s');

    clock = 102_000;
    const state2 = structuredClone(CODEX_STATE_FIXTURE);
    state2.thread.usage.total.output_tokens += 120; // 60.0 tok/s over 2s
    const tree2 = await renderFn(state2);
    assertValidCodexTree(tree2);
    expect(JSON.stringify(tree2)).toContain('60.0 tok/s');

    fs.rmSync(path.dirname(tmpCfgPath), { recursive: true, force: true });
  });
});
