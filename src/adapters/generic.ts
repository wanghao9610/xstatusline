import type {
  AdapterParseOptions,
  HarnessAdapter,
  NormalizedStatusContext,
} from '../core/types.js';
import { getTerminalWidth } from '../render/width.js';
import {
  asBoolean,
  asNumber,
  asString,
  deriveContextWindow,
  extractWorktreeBasename,
  isRecord,
  resolveColorLevel,
} from './shared.js';

export type GenericParseOptions = AdapterParseOptions;

export function detectGenericPayload(payload: unknown): number {
  return isRecord(payload) ? 0.1 : 0;
}

export function parseGenericPayload(
  payload: unknown,
  options?: GenericParseOptions,
): NormalizedStatusContext {
  const root = isRecord(payload) ? payload : {};
  const workspaceRaw = isRecord(root.workspace) ? root.workspace : undefined;
  const costRaw = isRecord(root.cost) ? root.cost : undefined;
  const cwRaw = isRecord(root.context_window) ? root.context_window : undefined;
  const tokensRaw = isRecord(root.tokens) ? root.tokens : undefined;
  const vcsRaw = isRecord(root.vcs) ? root.vcs : isRecord(root.git) ? root.git : undefined;
  const vimRaw = isRecord(root.vim) ? root.vim : undefined;
  const effortRaw = isRecord(root.effort) ? root.effort : undefined;

  let model: NormalizedStatusContext['model'];
  if (typeof root.model === 'string' && root.model.length > 0) {
    model = { id: root.model, displayName: root.model };
  } else if (isRecord(root.model)) {
    const id = asString(root.model.id);
    const displayName = asString(root.model.display_name) ?? asString(root.model.name) ?? id;
    if (displayName) {
      model = {
        id,
        displayName,
        reasoningEffort: asString(root.model.effort) ?? asString(root.model.reasoning_level),
      };
    }
  }

  const contextWindow = deriveContextWindow({
    usedTokens: asNumber(cwRaw?.used_tokens) ?? asNumber(cwRaw?.context_tokens),
    maxTokens: asNumber(cwRaw?.context_window_size) ?? asNumber(cwRaw?.max_tokens),
    usedPercent: asNumber(cwRaw?.used_percentage) ?? asNumber(cwRaw?.used_percent),
    remainingPercent: asNumber(cwRaw?.remaining_percentage) ?? asNumber(cwRaw?.remaining_percent),
  });

  const tokensInput =
    asNumber(tokensRaw?.input) ??
    asNumber(tokensRaw?.input_tokens) ??
    asNumber(cwRaw?.total_input_tokens) ??
    asNumber(cwRaw?.input_tokens);
  const tokensOutput =
    asNumber(tokensRaw?.output) ??
    asNumber(tokensRaw?.output_tokens) ??
    asNumber(cwRaw?.total_output_tokens) ??
    asNumber(cwRaw?.output_tokens);
  const cachedRead =
    asNumber(tokensRaw?.cachedRead) ??
    asNumber(tokensRaw?.cache_read_input_tokens) ??
    asNumber(cwRaw?.cache_read_input_tokens);
  const cachedWrite =
    asNumber(tokensRaw?.cachedWrite) ??
    asNumber(tokensRaw?.cache_creation_input_tokens) ??
    asNumber(cwRaw?.cache_creation_input_tokens);
  const tokensTotal =
    asNumber(tokensRaw?.total) ??
    (tokensInput !== undefined || tokensOutput !== undefined
      ? (tokensInput ?? 0) + (tokensOutput ?? 0)
      : undefined);

  const tokens =
    tokensInput !== undefined ||
    tokensOutput !== undefined ||
    cachedRead !== undefined ||
    cachedWrite !== undefined ||
    tokensTotal !== undefined
      ? {
          input: tokensInput,
          output: tokensOutput,
          cachedRead,
          cachedWrite,
          total: tokensTotal,
        }
      : undefined;

  const totalUsd = asNumber(costRaw?.total_cost_usd) ?? asNumber(costRaw?.total_usd);
  const linesAdded = asNumber(costRaw?.total_lines_added) ?? asNumber(costRaw?.lines_added);
  const linesRemoved = asNumber(costRaw?.total_lines_removed) ?? asNumber(costRaw?.lines_removed);
  const cost =
    totalUsd !== undefined || linesAdded !== undefined || linesRemoved !== undefined
      ? {
          ...(totalUsd !== undefined ? { totalUsd } : {}),
          ...(linesAdded !== undefined ? { linesAdded } : {}),
          ...(linesRemoved !== undefined ? { linesRemoved } : {}),
        }
      : undefined;

  const branch =
    asString(vcsRaw?.branch) ?? asString(workspaceRaw?.branch) ?? asString(root.branch);
  const worktree =
    asString(vcsRaw?.worktree) ??
    asString(vcsRaw?.client) ??
    asString(workspaceRaw?.git_worktree) ??
    extractWorktreeBasename(asString(vcsRaw?.path));
  const dirty = asBoolean(vcsRaw?.dirty);
  const vcsType = asString(vcsRaw?.type)?.toLowerCase();
  const vcs =
    branch !== undefined || worktree !== undefined || dirty !== undefined || vcsType !== undefined
      ? {
          type: (vcsType === 'jj' ? 'jj' : 'git') as 'git' | 'jj',
          ...(branch !== undefined ? { branch } : {}),
          ...(worktree !== undefined ? { worktree } : {}),
          ...(dirty !== undefined ? { dirty } : {}),
        }
      : undefined;

  const cwd =
    asString(workspaceRaw?.current_dir) ?? asString(workspaceRaw?.cwd) ?? asString(root.cwd) ?? '';

  const projectDir = asString(workspaceRaw?.project_dir) ?? asString(workspaceRaw?.repo_root);

  return {
    harness: {
      id: 'generic',
      displayName: asString(root.harness_name) ?? 'Generic',
      version: asString(root.version),
    },
    session: {
      id: asString(root.session_id),
      name: asString(root.session_name) ?? asString(root.conversation_title),
      agentState: asString(root.agent_state),
      effort: asString(effortRaw?.level) ?? model?.reasoningEffort,
      vimMode: asString(vimRaw?.mode),
      durationMs: asNumber(costRaw?.total_duration_ms),
      transcriptPath: asString(root.transcript_path),
    },
    model,
    contextWindow,
    ...(tokens ? { tokens } : {}),
    cost,
    workspace: {
      cwd,
      projectDir,
    },
    vcs,
    terminal: {
      width: options?.terminalWidth ?? getTerminalWidth(120, options?.env ?? process.env),
      colorLevel: resolveColorLevel(options?.colorLevel, options?.env),
    },
    rawPayload: payload,
  };
}

export const genericAdapter: HarnessAdapter = {
  id: 'generic',
  displayName: 'Generic CLI',
  shortCode: 'CLI',
  protocol: 'stdin-ansi',
  detect: detectGenericPayload,
  parse: parseGenericPayload,
};
