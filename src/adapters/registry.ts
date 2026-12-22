import { detectHarnessFromPayload } from '../core/detect.js';
import type {
  AdapterParseOptions,
  HarnessAdapter,
  HarnessId,
  NormalizedStatusContext,
} from '../core/types.js';
import { agyAdapter } from './agy.js';
import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';
import { genericAdapter } from './generic.js';
import { grokAdapter } from './grok.js';
import { piAdapter } from './pi.js';

export type ParsePayloadOptions = AdapterParseOptions & {
  harness?: HarnessId;
};

export const ADAPTER_REGISTRY: Record<HarnessId, HarnessAdapter> = {
  claude: claudeAdapter,
  agy: agyAdapter,
  grok: grokAdapter,
  codex: codexAdapter,
  pi: piAdapter,
  generic: genericAdapter,
};

export function getAdapter(id: HarnessId): HarnessAdapter {
  return ADAPTER_REGISTRY[id] ?? genericAdapter;
}

export function listAdapters(): HarnessAdapter[] {
  return [claudeAdapter, agyAdapter, grokAdapter, codexAdapter, piAdapter, genericAdapter];
}

export function parsePayload(raw: unknown, options?: ParsePayloadOptions): NormalizedStatusContext {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      parsed = {};
    } else {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = {};
      }
    }
  }

  const harnessId = options?.harness ?? detectHarnessFromPayload(parsed);
  const adapter = getAdapter(harnessId);
  return adapter.parse(parsed, options);
}
