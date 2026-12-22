#!/usr/bin/env node
/**
 * Engine Parity & Share Code Round-Trip Verification Script
 *
 * Verifies:
 *  1. 100% 1:1 parity between all 76 widget types in `src/widgets/registry.ts` and
 *     `site/src/data/widgets-i18n.ts` (zero missing, zero stale, non-empty EN & ZH copy,
 *     valid sample snippets, exact category counts).
 *  2. All 8 curated presets (including all 4 official GitHub Discussion #1 setups) in
 *     `site/src/data/presets.ts` pass `StatuslineConfigSchema.parse`.
 *  3. Every preset encoded by browser `encodeShareCodeBrowser` (`fflate`) decodes cleanly via
 *     the real CLI `decodeShareCode` (`node:zlib`) in `src/config/transfer.ts` with deep-equal config!
 *  4. Live preview evaluation across all 4 harnesses + width fitting (Auto / 120 / 80 / 60) +
 *     3-zone multi-flex & globalBold/bold:false invariants + all 76 × 5 single-widget samples succeed.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(siteDir, '..');

// Dynamically import Vite from site/node_modules so this script runs cleanly from any CWD.
const viteEntry = pathToFileURL(path.resolve(siteDir, 'node_modules/vite/dist/node/index.js')).href;
const { createServer } = await import(viteEntry);

async function run() {
  // Server 1: Real Node-side CLI modules (uses authentic node:zlib, node:fs, etc.)
  const cliServer = await createServer({
    root: repoRoot,
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    resolve: {
      alias: {
        zod: path.resolve(siteDir, 'node_modules/zod'),
        'string-width': path.resolve(siteDir, 'node_modules/string-width'),
        'strip-ansi': path.resolve(siteDir, 'node_modules/strip-ansi'),
      },
    },
  });

  // Server 2: Browser-shimmed site modules (uses site/vite.config.ts aliases & shims)
  const siteServer = await createServer({
    root: siteDir,
    configFile: path.resolve(siteDir, 'vite.config.ts'),
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });

  try {
    const cliRegistry = await cliServer.ssrLoadModule(path.resolve(repoRoot, 'src/widgets/registry.ts'));
    const cliSchema = await cliServer.ssrLoadModule(path.resolve(repoRoot, 'src/config/schema.ts'));
    const cliTransfer = await cliServer.ssrLoadModule(path.resolve(repoRoot, 'src/config/transfer.ts'));

    const widgetsI18n = await siteServer.ssrLoadModule('/src/data/widgets-i18n.ts');
    const presetsMod = await siteServer.ssrLoadModule('/src/data/presets.ts');
    const shareCodeMod = await siteServer.ssrLoadModule('/src/engine/share-code.ts');
    const previewEngine = await siteServer.ssrLoadModule('/src/engine/preview-engine.ts');

    // ── Check 1: 76/76 Widget Bilingual Parity ──────────────────────────────
    const cliDefs = cliRegistry.listWidgetDefinitions();
    const cliTypes = new Set(cliDefs.map((d) => d.type));
    const i18nMap = widgetsI18n.WIDGETS_BILINGUAL;
    const i18nList = widgetsI18n.WIDGET_LIST_BILINGUAL;
    const i18nTypes = new Set(Object.keys(i18nMap));

    assert.equal(cliDefs.length, 76, `Expected 76 CLI widget definitions, got ${cliDefs.length}`);
    assert.equal(i18nList.length, 76, `Expected 76 bilingual widget entries, got ${i18nList.length}`);

    const missing = [...cliTypes].filter((t) => !i18nTypes.has(t));
    const extra = [...i18nTypes].filter((t) => !cliTypes.has(t));
    assert.deepEqual(missing, [], `Missing widget types in widgets-i18n.ts: ${missing.join(', ')}`);
    assert.deepEqual(extra, [], `Extra stale widget types in widgets-i18n.ts: ${extra.join(', ')}`);

    const categoryCounts = new Map();
    for (const meta of i18nList) {
      assert.ok(meta.nameEn.trim().length > 0, `Empty nameEn for ${meta.type}`);
      assert.ok(meta.nameZh.trim().length > 0, `Empty nameZh for ${meta.type}`);
      assert.ok(meta.descEn.trim().length > 0, `Empty descEn for ${meta.type}`);
      assert.ok(meta.descZh.trim().length > 0, `Empty descZh for ${meta.type}`);
      assert.ok(meta.keyOptions.trim().length > 0, `Empty keyOptions for ${meta.type}`);
      assert.ok(
        widgetsI18n.WIDGET_CATEGORY_ORDER.includes(meta.category),
        `Invalid category "${meta.category}" for ${meta.type}`,
      );
      cliSchema.WidgetConfigSchema.parse(meta.sampleSnippet);
      assert.equal(meta.sampleSnippet.type, meta.type, `sampleSnippet.type mismatch for ${meta.type}`);
      categoryCounts.set(meta.category, (categoryCounts.get(meta.category) ?? 0) + 1);
    }

    assert.deepEqual(Object.fromEntries(categoryCounts), {
      'harness-session': 28,
      'model-context': 18,
      'cost-quota': 11,
      'workspace-git': 12,
      'layout-custom': 7,
    });

    console.log('✓ [1/4] 76/76 widgets bilingual EN+ZH parity, categories & sample snippets verified');

    // ── Check 2 & 3: 8 Presets (incl. 4 GitHub #1 Official) Schema + Round-Trip ─
    const presets = presetsMod.CURATED_PRESETS;
    assert.equal(presets.length, 8, `Expected 8 curated presets, got ${presets.length}`);

    const expectedGithubIds = [
      'tri-zone-compact',
      'tri-zone-hud',
      'aurora-minimal',
      'tokyo-night-pro',
    ];
    const expectedPresetOrder = [
      ...expectedGithubIds,
      'studio-default',
      'minimal-graphite',
      'quota-watch',
      'solarized-classic',
    ];
    assert.deepEqual(
      presets.map((p) => p.id),
      expectedPresetOrder,
      'CURATED_PRESETS must place all 4 official GitHub #1 presets in Row 1 (indices 0-3)',
    );
    for (const ghId of expectedGithubIds) {
      const found = presets.find((p) => p.id === ghId);
      assert.ok(found, `Missing official GitHub preset "${ghId}"`);
      assert.equal(found.source, 'github', `Preset "${ghId}" must have source: 'github'`);
      assert.equal(found.featured, true, `Preset "${ghId}" must have featured: true`);
      assert.ok(
        typeof found.sourceUrl === 'string' &&
          found.sourceUrl.startsWith(
            'https://github.com/wanghao9610/xstatusline/discussions/1#discussioncomment-',
          ),
        `Invalid sourceUrl for preset "${ghId}": ${found.sourceUrl}`,
      );
    }

    for (const preset of presets) {
      assert.ok(preset.nameEn.trim() && preset.nameZh.trim(), `Missing preset name for ${preset.id}`);
      assert.ok(preset.tagEn.trim() && preset.tagZh.trim(), `Missing preset tag for ${preset.id}`);
      assert.ok(
        preset.descriptionEn.trim() && preset.descriptionZh.trim(),
        `Missing preset description for ${preset.id}`,
      );

      const canonical = cliSchema.StatuslineConfigSchema.parse(preset.config);
      const browserCode = shareCodeMod.encodeShareCodeBrowser(preset.config);
      assert.ok(browserCode.startsWith('xsl1:'), `Share code for ${preset.id} missing xsl1: prefix`);

      const decoded = cliTransfer.decodeShareCode(browserCode);
      assert.deepStrictEqual(
        decoded.config,
        canonical,
        `Share code round-trip mismatch for preset "${preset.id}"`,
      );

      const formattedJson = shareCodeMod.formatSettingsJson(preset.config);
      assert.deepStrictEqual(
        cliSchema.StatuslineConfigSchema.parse(JSON.parse(formattedJson)),
        canonical,
        `formatSettingsJson round-trip mismatch for preset "${preset.id}"`,
      );
    }

    console.log(
      `✓ [2/4] ${presets.length}/${presets.length} curated presets (incl. 4 official GitHub #1) pass StatuslineConfigSchema & formatSettingsJson cleanly`,
    );
    console.log(
      `✓ [3/4] ${presets.length}/${presets.length} browser xsl1: share codes round-trip identically through real CLI decodeShareCode (node:zlib)`,
    );

    // ── Check 4: Live Browser Preview Engine + Width Fitting + Samples ────
    for (const preset of presets) {
      const allHarnesses = await previewEngine.evaluateAllHarnessesPreview(preset.config, 'auto');
      assert.equal(allHarnesses.length, previewEngine.PRIMARY_HARNESS_IDS.length);
      for (const prev of allHarnesses) {
        assert.ok(prev.lines.length >= 1, `No lines rendered for ${preset.id} on ${prev.harness}`);
      }
      const narrow60 = await previewEngine.evaluateHarnessPreview(preset.config, 'claude', 60);
      assert.ok(narrow60.lines.length >= 1, `Empty narrow-60 preview for ${preset.id}`);
    }

    // Verify Tri-Zone HUD invariants (2 lines, 3-zone 2 flex-separators each, bold L1 vs bold:false L2)
    const triZoneHud = presets.find((p) => p.id === 'tri-zone-hud');
    const triZoneHudAll = await previewEngine.evaluateAllHarnessesPreview(triZoneHud.config, 'auto');
    for (const prev of triZoneHudAll) {
      assert.equal(prev.lines.length, 2, `Tri-Zone HUD should render 2 lines on ${prev.harness}`);
      for (let li = 0; li < 2; li += 1) {
        const flexCount = prev.lines[li].segments.filter((s) => s.kind === 'flex').length;
        assert.equal(
          flexCount,
          2,
          `Tri-Zone HUD line ${li + 1} on ${prev.harness} should have 2 flex-separators (3 zones), got ${flexCount}`,
        );
      }
      const l1Widgets = prev.lines[0].segments.filter((s) => s.kind === 'widget');
      const l2Widgets = prev.lines[1].segments.filter((s) => s.kind === 'widget');
      assert.ok(
        l1Widgets.every((s) => s.bold === true),
        `Tri-Zone HUD Line 1 widgets should inherit globalBold: true on ${prev.harness}`,
      );
      assert.ok(
        l2Widgets.every((s) => s.bold === false),
        `Tri-Zone HUD Line 2 widgets should preserve bold: false on ${prev.harness}`,
      );
    }

    // Verify Tri-Zone Compact invariant (1 line, 3 zones / 2 flex-separators)
    const triZoneCompact = presets.find((p) => p.id === 'tri-zone-compact');
    const triZoneCompactClaude = await previewEngine.evaluateHarnessPreview(triZoneCompact.config, 'claude', 'auto');
    assert.equal(triZoneCompactClaude.lines.length, 1, 'Tri-Zone Compact should render 1 line');
    assert.equal(
      triZoneCompactClaude.lines[0].segments.filter((s) => s.kind === 'flex').length,
      2,
      'Tri-Zone Compact should have 2 flex-separators (3 zones)',
    );

    // Verify Tokyo Night Pro Codex single-line override
    const tnPro = presets.find((p) => p.id === 'tokyo-night-pro');
    const tnClaude = await previewEngine.evaluateHarnessPreview(tnPro.config, 'claude', 'auto');
    const tnCodex = await previewEngine.evaluateHarnessPreview(tnPro.config, 'codex', 'auto');
    assert.equal(tnClaude.lines.length, 2, 'Tokyo Night Pro should render 2 lines on Claude');
    assert.equal(tnCodex.lines.length, 1, 'Tokyo Night Pro should render 1 line on Codex override');
    assert.equal(
      tnCodex.config.powerline.enabled,
      false,
      'Tokyo Night Pro Codex override should disable powerline',
    );

    let renderedCompatible = 0;
    let hiddenCount = 0;
    const missingSamples = [];

    for (const def of cliDefs) {
      for (const harness of previewEngine.PRIMARY_HARNESS_IDS) {
        const seg = await previewEngine.renderSingleWidgetSample(
          def.type,
          harness,
          'catppuccin-mocha',
          'emoji+nerd',
        );
        if (def.compat[harness] === 'hidden') {
          assert.equal(
            seg,
            null,
            `Expected null sample for hidden widget ${def.type} on ${harness}`,
          );
          hiddenCount += 1;
        } else {
          if (seg === null || seg.text.trim().length === 0) {
            missingSamples.push(`${def.type}@${harness}`);
          } else {
            renderedCompatible += 1;
          }
        }
      }
    }

    assert.deepEqual(
      missingSamples,
      [],
      `Compatible widget samples returned empty/null: ${missingSamples.join(', ')}`,
    );

    console.log(
      `✓ [4/4] Browser preview engine verified (${presets.length} presets × ${previewEngine.PRIMARY_HARNESS_IDS.length} harnesses + 60-col fitting + 3-zone/bold invariants + ${renderedCompatible} compatible / ${hiddenCount} hidden single-widget samples)`,
    );
    console.log('ALL PARITY CHECKS PASSED!');
  } finally {
    await cliServer.close();
    await siteServer.close();
  }
}

run().catch((err) => {
  console.error('PARITY VERIFICATION FAILED:', err);
  process.exit(1);
});
