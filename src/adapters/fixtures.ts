import type {
  AdapterParseOptions,
  NormalizedStatusContext,
  PrimaryHarnessId,
  ProjectCostInfo,
  ServiceStatusHistoryLevel,
} from '../core/types.js';
import { parsePayload } from './registry.js';

function createMockRawPayloads(now: number): Record<PrimaryHarnessId, Record<string, unknown>> {
  const fiveHourResetSec = Math.floor((now + 2.25 * 3600 * 1000) / 1000);
  const weeklyResetSec = Math.floor((now + 4.5 * 86400 * 1000) / 1000);
  const agyFiveHourResetIso = new Date(now + 8100 * 1000).toISOString();
  const agyWeeklyResetIso = new Date(now + 403200 * 1000).toISOString();

  return {
    claude: {
      session_id: 'cc-sess-9f3a81b2',
      session_name: 'multi-harness-engine',
      prompt_id: 'prompt-14',
      transcript_path: '/tmp/claude-transcript-9f3a81b2.jsonl',
      cwd: '/Users/dev/projects/xstatusline',
      version: '2.1.334',
      output_style: { name: 'default' },
      exceeds_200k_tokens: false,
      fast_mode: false,
      thinking: { enabled: true },
      model: {
        id: 'claude-opus-5-5',
        display_name: 'Claude Opus 5.5',
      },
      workspace: {
        current_dir: '/Users/dev/projects/xstatusline',
        project_dir: '/Users/dev/projects/xstatusline',
        added_dirs: ['/Users/dev/projects/shared-kit', '/Users/dev/projects/docs'],
        repo: { host: 'github.com', owner: 'dev', name: 'xstatusline' },
      },
      cost: {
        total_cost_usd: 0.4825,
        total_duration_ms: 814000,
        total_api_duration_ms: 146200,
        total_lines_added: 142,
        total_lines_removed: 38,
      },
      context_window: {
        total_input_tokens: 118400,
        total_output_tokens: 19250,
        context_window_size: 200000,
        current_usage: {
          input_tokens: 14800,
          output_tokens: 3120,
          cache_creation_input_tokens: 9200,
          cache_read_input_tokens: 60000,
        },
        used_percentage: 42,
        remaining_percentage: 58,
      },
      effort: { level: 'high' },
      rate_limits: {
        five_hour: {
          used_percentage: 36.5,
          resets_at: fiveHourResetSec,
        },
        seven_day: {
          used_percentage: 24.0,
          resets_at: weeklyResetSec,
        },
        seven_day_sonnet: {
          used_percentage: 14.5,
          resets_at: weeklyResetSec,
        },
        seven_day_opus: {
          used_percentage: 29.0,
          resets_at: weeklyResetSec,
        },
        spend_limit: {
          used_percentage: 18.2,
          resets_at: Math.floor((now + 18 * 86400 * 1000) / 1000),
          used_usd: 18.2,
          limit_usd: 100,
          period: 'monthly',
          currency: 'USD',
        },
      },
      prompt_cache: {
        warm: true,
        caching_observed: true,
        ttl: '5m',
        expires_at: Math.floor((now + 240_000) / 1000),
        requests: 14,
        misses: 1,
        expected_rebuilds: 1,
        hit_ratio: 0.928,
        cache_write_tokens: 9200,
        miss_recache_tokens: 18400,
        last_miss_at: Math.floor((now - 180_000) / 1000),
        last_miss_cause: {
          causes: ['tools_changed'],
          tools_added: 2,
          tools_removed: 0,
          system_char_delta: 0,
        },
        miss_causes: { tools_changed: 1 },
        recache_tokens_if_cold: 69200,
      },
      vim: { mode: 'NORMAL' },
      agent: { name: 'architect' },
      worktree: {
        name: 'feat-statusline',
        path: '/Users/dev/projects/xstatusline-wt',
        branch: 'feat/multi-harness',
        original_cwd: '/Users/dev/projects/xstatusline',
        original_branch: 'main',
      },
      pr: {
        number: 142,
        url: 'https://github.com/dev/xstatusline/pull/142',
        review_state: 'APPROVED',
        title: 'Expand multi-harness widgets',
        kind: 'pr',
      },
    },

    agy: {
      cwd: '/Users/dev/projects/xstatusline',
      session_id: 'agy-sess-4b2c1d9e',
      conversation_id: 'conv-77a1f02e-9c44',
      conversation_title: 'Unified Statusline Engine',
      version: '1.5.21',
      product: 'antigravity-cli',
      exceeds_200k_tokens: false,
      model: {
        id: 'gemini-4-neon',
        display_name: 'Gemini 4 Neon',
        effort: 'high',
      },
      workspace: {
        current_dir: '/Users/dev/projects/xstatusline',
        project_dir: '/Users/dev/projects/xstatusline',
      },
      context_window: {
        total_input_tokens: 184200,
        total_output_tokens: 28600,
        context_window_size: 1000000,
        used_percentage: 61.0,
        remaining_percentage: 39.0,
        current_usage: {
          input_tokens: 124000,
          output_tokens: 6400,
          cache_creation_input_tokens: 46000,
          cache_read_input_tokens: 440000,
        },
      },
      cost: {
        total_usd: 0.314,
        subagent_usd: 0.042,
        estimated: false,
      },
      quota: {
        'gemini-5h': {
          remaining_fraction: 0.72,
          reset_time: agyFiveHourResetIso,
          reset_in_seconds: 8100,
          disabled: false,
        },
        'gemini-weekly': {
          remaining_fraction: 0.81,
          reset_time: agyWeeklyResetIso,
          reset_in_seconds: 403200,
          disabled: false,
        },
        'claude-5h': {
          remaining_fraction: 0.86,
          reset_time: agyFiveHourResetIso,
          reset_in_seconds: 8100,
          disabled: false,
        },
        'gpt-5h': {
          remaining_fraction: 0.91,
          reset_time: agyFiveHourResetIso,
          reset_in_seconds: 8100,
          disabled: false,
        },
        ai_credits: {
          remaining_amount: 480,
          disabled: false,
        },
      },
      banked_resets: {
        total_remaining: 3,
        claimable_count: 1,
        soonest_expire_time: new Date(now + 5 * 86400 * 1000).toISOString(),
      },
      vcs: {
        type: 'git',
        branch: 'feat/multi-harness',
        dirty: true,
      },
      agent: { name: 'antigravity' },
      agent_state: 'working',
      cycle_mode: 'auto',
      sandbox: {
        enabled: true,
        allow_network: true,
      },
      subagents: [
        { name: 'qa-bot', role: 'qa', model: 'gemini-4-hydrogen', status: 'running' },
        { name: 'ui-bot', role: 'ui', model: 'gemini-4-neon', status: 'running' },
        { name: 'docs-bot', role: 'docs', model: 'gemini-4-hydrogen', status: 'done' },
      ],
      vim: { mode: 'INSERT' },
      plan_tier: 'Google AI Pro',
      email: 'dev@example.com',
      artifact_count: 3,
      pending_input_count: 0,
      tool_confirmation_pending: false,
      task_count: 2,
      terminal_width: 120,
    },

    grok: {
      schema_version: 1,
      version: '2.0.7',
      cwd: '/Users/dev/projects/xstatusline',
      session_id: 'grok-sess-8e1f03a4',
      session_name: 'perf-profiling',
      prompt_id: 'prompt-21',
      trigger: 'state',
      model: {
        id: 'grok-4.7',
        display_name: 'Grok 4.7',
      },
      workspace: {
        current_dir: '/Users/dev/projects/xstatusline',
        repo_root: '/Users/dev/projects/xstatusline',
        branch: 'feat/multi-harness',
        repo: { host: 'github.com', owner: 'dev', name: 'xstatusline' },
      },
      cost: {
        total_duration_ms: 1345000,
        total_cost_usd: 0.624,
        total_api_duration_ms: 198400,
      },
      context_window: {
        context_window_size: 256000,
        context_tokens: 189440,
        session_input_tokens: 312800,
        session_output_tokens: 41200,
        used_percentage: 74,
        remaining_percentage: 26,
        session_usage: {
          input_tokens: 312800,
          output_tokens: 41200,
          cache_creation_input_tokens: 18400,
          cache_read_input_tokens: 142000,
        },
        auto_compact_threshold_percent: 85,
      },
      effort: { level: 'medium' },
      turn: {
        started_at_ms: now - 4200,
      },
    },

    codex: {
      app: {
        cli_version: '0.173.0',
        display_mode: 'standard',
      },
      config: {
        statusline_items: [
          'model-with-reasoning',
          'context-remaining',
          'five-hour-limit',
          'weekly-limit',
          'git-branch',
        ],
        profile: 'work',
      },
      account: {
        rate_limits: [
          {
            limit_id: 'codex-default',
            limit_name: 'Codex',
            primary_limit: {
              used_percent: 48,
              window_minutes: 300,
              resets_at: fiveHourResetSec,
            },
            secondary_limit: {
              used_percent: 31,
              window_minutes: 10080,
              resets_at: weeklyResetSec,
            },
          },
          {
            limit_id: 'gpt-6.2-mini',
            limit_name: 'GPT-6.2-Mini',
            primary_limit: {
              used_percent: 16,
              window_minutes: 300,
              resets_at: fiveHourResetSec,
            },
            secondary_limit: {
              used_percent: 9,
              window_minutes: 10080,
              resets_at: weeklyResetSec,
            },
          },
        ],
        workspace: { headline: 'Pro Workspace' },
      },
      thread: {
        id: 'thr_0196f8b2a1c4',
        name: 'Codex MCP Footer',
        agent: { state: 'thinking' },
        model: {
          display_name: 'GPT-6.2-Sol',
          id: 'gpt-6.2-sol',
          provider: 'openai',
          reasoning_level: 'xhigh',
          service_tier: 'pro',
          service_tier_display_name: 'Pro',
          access_program: 'standard',
        },
        workspace: {
          cwd: '/Users/dev/projects/xstatusline',
        },
        usage: {
          context: {
            context_window_size: 200000,
            used_tokens: 110000,
            used_percentage: 55,
          },
          total: {
            total_input_tokens: 225400,
            cache_read_input_tokens: 134000,
            cache_write_input_tokens: 12800,
            other_input_tokens: 78600,
            output_tokens: 27900,
          },
          cost: {
            total_cost_usd: 0.295,
            total_credits: 42,
          },
        },
        approval: {
          policy: 'on-request',
          reviewer: 'user',
        },
        permissions: {
          display_name: 'Workspace Write',
          type: 'managed',
          file_system: { type: 'restricted' },
          network: 'restricted',
        },
      },
    },

    pi: {
      harness: 'pi',
      schema_version: 1,
      version: '1.11.0',
      cwd: '/Users/dev/projects/xstatusline',
      session_id: 'pi-sess-6d4e9a12',
      session_name: 'pi-extension-bridge',
      transcript_path: '/tmp/pi-session-6d4e9a12.jsonl',
      terminal_width: 120,
      model: {
        id: 'deepseek-v4.1-flash',
        display_name: 'DeepSeek V4.1 Flash',
        provider: 'deepseek',
        reasoning: true,
        context_window: 200000,
      },
      thinking: {
        enabled: true,
        level: 'high',
      },
      context_window: {
        context_window_size: 200000,
        used_tokens: 76400,
        used_percentage: 38.2,
        remaining_percentage: 61.8,
        usable_threshold_percent: 91.8,
        total_input_tokens: 132600,
        total_output_tokens: 24800,
        total_cache_read_tokens: 286000,
        total_cache_write_tokens: 22400,
        current_usage: {
          input_tokens: 10800,
          output_tokens: 2640,
          cache_read_input_tokens: 60400,
          cache_write_input_tokens: 5200,
        },
      },
      prompt_cache: {
        hit_ratio: 0.791,
        warm: true,
        ttl: '5m',
        ttl_seconds: 300,
        expires_at: now + 225_000,
        requests: 10,
        misses: 1,
        cache_write_tokens: 5200,
        miss_recache_tokens: 14800,
        last_miss_at: now - 165_000,
      },
      cost: {
        total_usd: 0.348,
        estimated: false,
        total_duration_ms: 585_000,
        total_api_duration_ms: 92_400,
      },
      session: {
        turn_count: 7,
        turn_duration_ms: 9_600,
        compaction_count: 1,
        compaction_details: {
          auto: 1,
          manual: 0,
          unknown: 0,
          reclaimed_tokens: 54_000,
        },
      },
      speed: {
        output_tok_per_sec: 64.2,
        input_tok_per_sec: 342.8,
        total_tok_per_sec: 407.0,
      },
      agent_state: 'working',
      pending_input_count: 0,
      tool_confirmation_pending: false,
      exceeds_200k_tokens: false,
      vcs: {
        type: 'git',
        branch: 'feat/multi-harness',
      },
      workspace: {
        current_dir: '/Users/dev/projects/xstatusline',
      },
    },
  };
}

export const MOCK_RAW_PAYLOADS: Record<PrimaryHarnessId, unknown> = createMockRawPayloads(
  Date.now(),
);

const MOCK_GIT_ENRICHMENT: Record<PrimaryHarnessId, NonNullable<NormalizedStatusContext['vcs']>> = {
  claude: {
    type: 'git',
    branch: 'feat/multi-harness',
    sha: 'a1b2c3d',
    dirty: true,
    staged: 2,
    unstaged: 3,
    untracked: 1,
    ahead: 1,
    behind: 0,
    insertions: 142,
    deletions: 38,
    remoteHost: 'github.com',
    remoteOwner: 'dev',
    remoteRepo: 'xstatusline',
    upstreamHost: 'github.com',
    upstreamOwner: 'xstatusline',
    upstreamRepo: 'xstatusline',
    isFork: true,
    pr: {
      number: 142,
      url: 'https://github.com/dev/xstatusline/pull/142',
      reviewState: 'APPROVED',
      title: 'Expand multi-harness widgets',
      kind: 'pr',
      ciChecks: { state: 'passing', failing: 0, pending: 0, success: 5 },
    },
  },
  agy: {
    type: 'git',
    branch: 'feat/multi-harness',
    sha: 'a1b2c3d',
    dirty: true,
    staged: 1,
    unstaged: 2,
    untracked: 0,
    ahead: 2,
    behind: 0,
    insertions: 84,
    deletions: 19,
    remoteHost: 'github.com',
    remoteOwner: 'dev',
    remoteRepo: 'xstatusline',
    upstreamHost: 'github.com',
    upstreamOwner: 'xstatusline',
    upstreamRepo: 'xstatusline',
    isFork: true,
    pr: {
      number: 142,
      url: 'https://github.com/dev/xstatusline/pull/142',
      reviewState: 'APPROVED',
      title: 'Expand multi-harness widgets',
      kind: 'pr',
      ciChecks: { state: 'passing', failing: 0, pending: 0, success: 5 },
    },
  },
  grok: {
    type: 'git',
    branch: 'feat/multi-harness',
    sha: 'a1b2c3d',
    dirty: true,
    staged: 0,
    unstaged: 4,
    untracked: 1,
    ahead: 1,
    behind: 1,
    insertions: 63,
    deletions: 27,
    remoteHost: 'github.com',
    remoteOwner: 'dev',
    remoteRepo: 'xstatusline',
    upstreamHost: 'github.com',
    upstreamOwner: 'xstatusline',
    upstreamRepo: 'xstatusline',
    isFork: true,
    pr: {
      number: 142,
      url: 'https://github.com/dev/xstatusline/pull/142',
      reviewState: 'APPROVED',
      title: 'Expand multi-harness widgets',
      kind: 'pr',
      ciChecks: { state: 'passing', failing: 0, pending: 0, success: 5 },
    },
  },
  codex: {
    type: 'git',
    branch: 'feat/multi-harness',
    sha: 'a1b2c3d',
    dirty: true,
    staged: 3,
    unstaged: 1,
    untracked: 0,
    ahead: 0,
    behind: 0,
    insertions: 96,
    deletions: 12,
    remoteHost: 'github.com',
    remoteOwner: 'dev',
    remoteRepo: 'xstatusline',
    upstreamHost: 'github.com',
    upstreamOwner: 'xstatusline',
    upstreamRepo: 'xstatusline',
    isFork: true,
    pr: {
      number: 142,
      url: 'https://github.com/dev/xstatusline/pull/142',
      reviewState: 'APPROVED',
      title: 'Expand multi-harness widgets',
      kind: 'pr',
      ciChecks: { state: 'passing', failing: 0, pending: 0, success: 5 },
    },
  },
  pi: {
    type: 'git',
    branch: 'feat/multi-harness',
    sha: 'a1b2c3d',
    dirty: true,
    staged: 1,
    unstaged: 2,
    untracked: 0,
    ahead: 1,
    behind: 0,
    insertions: 72,
    deletions: 18,
    remoteHost: 'github.com',
    remoteOwner: 'dev',
    remoteRepo: 'xstatusline',
    upstreamHost: 'github.com',
    upstreamOwner: 'xstatusline',
    upstreamRepo: 'xstatusline',
    isFork: true,
    pr: {
      number: 142,
      url: 'https://github.com/dev/xstatusline/pull/142',
      reviewState: 'APPROVED',
      title: 'Expand multi-harness widgets',
      kind: 'pr',
      ciChecks: { state: 'passing', failing: 0, pending: 0, success: 5 },
    },
  },
};

const MOCK_PROJECT_COST: Record<PrimaryHarnessId, ProjectCostInfo> = {
  claude: { totalUsd: 12.84, sessionCount: 15, harnessTotalUsd: 8.42, harnessSessionCount: 8 },
  agy: { totalUsd: 12.84, sessionCount: 15, harnessTotalUsd: 1.96, harnessSessionCount: 3 },
  grok: { totalUsd: 12.84, sessionCount: 15, harnessTotalUsd: 1.18, harnessSessionCount: 2 },
  codex: { totalUsd: 12.84, sessionCount: 15, harnessTotalUsd: 0.93, harnessSessionCount: 1 },
  pi: { totalUsd: 12.84, sessionCount: 15, harnessTotalUsd: 0.35, harnessSessionCount: 1 },
};

export function getMockStatusContext(
  harnessId: PrimaryHarnessId,
  options?: AdapterParseOptions & { now?: number },
): NormalizedStatusContext {
  const now = options?.now ?? Date.now();
  const payloads = createMockRawPayloads(now);
  const parsed = parsePayload(payloads[harnessId], {
    ...options,
    harness: harnessId,
    now,
  });

  const gitMock = MOCK_GIT_ENRICHMENT[harnessId];
  const mockSessionPatch: Partial<NormalizedStatusContext['session']> =
    harnessId === 'agy'
      ? {
          durationMs: 642_000,
          apiDurationMs: 118_500,
          turnCount: 9,
          compactionCount: 1,
          compactionDetails: { auto: 1, manual: 0, unknown: 0, reclaimedTokens: 128_000 },
        }
      : harnessId === 'codex'
        ? {
            // Stateful Codex MCP tracker (session clock, active turn, turns, compactions).
            durationMs: 512_000,
            turnDurationMs: 2_800,
            turnCount: 6,
            compactionCount: 1,
          }
        : harnessId === 'claude'
          ? {
              turnCount: 8,
              compactionCount: 1,
              compactionDetails: { auto: 1, manual: 0, unknown: 0, reclaimedTokens: 84_500 },
              voiceEnabled: true,
              remoteControlEnabled: true,
              skills: {
                current: 'code-review',
                totalCalls: 3,
                recent: ['plan', 'test-runner', 'code-review'],
              },
            }
          : harnessId === 'pi'
            ? {}
            : {
                turnCount: 8,
                compactionCount: 1,
                compactionDetails: { auto: 0, manual: 1, unknown: 0, reclaimedTokens: 62_400 },
              };
  const mockSpeed =
    parsed.speed ??
    (harnessId === 'agy'
      ? {
          outputTokPerSec: 54.6,
          inputTokPerSec: 312.4,
          totalTokPerSec: 367.0,
          source: 'transcript' as const,
        }
      : harnessId === 'codex'
        ? {
            outputTokPerSec: 46.8,
            inputTokPerSec: 280.2,
            totalTokPerSec: 327.0,
            source: 'mcp-delta' as const,
          }
        : undefined);
  const mockHarness =
    harnessId === 'grok' && !parsed.harness.planTier
      ? { ...parsed.harness, planTier: 'Premium' }
      : harnessId === 'claude'
        ? {
            ...parsed.harness,
            serviceStatus: parsed.harness.serviceStatus ?? {
              indicator: 'none',
              description: 'All Systems Operational',
              history: [
                'none',
                'none',
                'minor',
                'none',
                'none',
                'none',
                'none',
                'none',
              ] as ServiceStatusHistoryLevel[],
              stale: false,
            },
          }
        : parsed.harness;
  const mockQuotas =
    parsed.quotas ??
    (harnessId === 'grok'
      ? {
          weekly: {
            label: 'plan',
            usedPercent: 28,
            remainingPercent: 72,
            resetsAt: now + (7 * 24 + 22) * 3_600_000,
          },
          extra: {
            'on-demand': {
              label: 'on-demand',
              usedPercent: 24.8,
              remainingPercent: 75.2,
              remainingAmount: 37.6,
              usedUsd: 12.4,
              limitUsd: 50,
              currency: 'USD',
              period: 'on-demand',
              resetsAt: now + (7 * 24 + 22) * 3_600_000,
            },
          },
        }
      : undefined);

  const mergedPr = parsed.vcs?.pr
    ? {
        ...gitMock.pr,
        ...parsed.vcs.pr,
        ...(parsed.vcs.pr.ciChecks
          ? { ciChecks: parsed.vcs.pr.ciChecks }
          : gitMock.pr?.ciChecks
            ? { ciChecks: gitMock.pr.ciChecks }
            : {}),
      }
    : gitMock.pr;

  return {
    ...parsed,
    harness: mockHarness,
    session: {
      ...parsed.session,
      ...mockSessionPatch,
    },
    ...(mockSpeed ? { speed: mockSpeed } : {}),
    ...(mockQuotas ? { quotas: mockQuotas } : {}),
    cost: {
      ...(parsed.cost ?? {}),
      project: MOCK_PROJECT_COST[harnessId],
    },
    workspace: {
      ...parsed.workspace,
      repoRoot:
        parsed.workspace.repoRoot ??
        parsed.workspace.projectDir ??
        '/Users/dev/projects/xstatusline',
    },
    vcs: {
      ...gitMock,
      ...parsed.vcs,
      branch: parsed.vcs?.branch ?? gitMock.branch,
      dirty: parsed.vcs?.dirty ?? gitMock.dirty,
      ...(mergedPr ? { pr: mergedPr } : {}),
    },
  };
}
