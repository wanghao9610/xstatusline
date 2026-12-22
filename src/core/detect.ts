import { detectAgyPayload } from '../adapters/agy.js';
import { detectClaudePayload } from '../adapters/claude.js';
import { detectCodexPayload } from '../adapters/codex.js';
import { detectGrokPayload } from '../adapters/grok.js';
import { detectPiPayload } from '../adapters/pi.js';
import type { HarnessId } from './types.js';

/**
 * Auto-detect which CLI harness produced a raw JSON payload using
 * binary-verified schema disambiguators:
 * 1. Pi (`harness: "pi"` / `product: "pi"` or `"pi-coding-agent"`)
 * 2. Codex (`app.cli_version` / `thread.{agent,workspace,usage}` / `account.rate_limits`)
 * 3. Antigravity / AGY (`product`, `conversation_id`, `conversation_title`, `quota`, `vcs`, `cost.total_usd`, `model.effort`, `agent_state`, `plan_tier`, `terminal_width`)
 * 4. Grok (`schema_version`, `trigger`, `workspace.repo_root`, `context_window.context_tokens`/`session_usage`, `turn.started_at_ms`, `worktree.main_worktree_root`)
 * 5. Claude (`output_style`, `rate_limits`, `prompt_cache`, `fast_mode`, `thinking`, `cost.total_lines_added`, `workspace.added_dirs`, `worktree.original_cwd`, or Claude-like fallback)
 * 6. Generic fallback for unknown or empty payloads
 */
export function detectHarnessFromPayload(payload: unknown): HarnessId {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return 'generic';
  }

  const candidates: Array<{ id: HarnessId; score: number }> = [
    { id: 'pi', score: detectPiPayload(payload) },
    { id: 'codex', score: detectCodexPayload(payload) },
    { id: 'agy', score: detectAgyPayload(payload) },
    { id: 'grok', score: detectGrokPayload(payload) },
    { id: 'claude', score: detectClaudePayload(payload) },
  ];

  let bestId: HarnessId = 'generic';
  let bestScore = 0.1;

  for (const candidate of candidates) {
    if (candidate.score > bestScore) {
      bestScore = candidate.score;
      bestId = candidate.id;
    }
  }

  return bestId;
}
