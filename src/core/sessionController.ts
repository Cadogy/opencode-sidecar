// Session-level behaviour (sessions, model/agent/variant selection, prompting,
// steering/queueing, streaming, permissions, forms, cancellation, budget guard,
// agent changes, usage) on top of the OpenCodeClient adapter. Free of VS Code
// APIs so it can be unit-tested.

import { BudgetTracker, nextLevel, type BudgetSettings } from "./budget";
import { buildPrompt, type PastedText, type PromptPayload, type ResolvedMention } from "./context";
import {
  CONTINUE_TEXT,
  deriveTaskFromHistory,
  oneLine,
  permissionDetail,
  runSteps,
  summarizeTask,
  type TaskNotice,
  type TaskRecord,
  type TaskStatus,
} from "./currentTask";
import { classifyError, describeForLog, type FriendlyError } from "./errors";
import { connectIntegration, type ConnectOutcome, type ConnectUi } from "./providerConnect";
import { mcpNameError, parseMcpTarget } from "../shared/mcp";
import { deriveProviders, integrationOf, type IntegrationInfo, type ProviderEntry } from "./providers";
import type { AgentDetail, ConfigSources } from "./agents";
import { sessionMarkdown } from "./exportMarkdown";
import { summarizeAnswer, validateAnswer } from "./forms";
import { reconstructSides, type FileSides } from "./patch";
import { pathKey, recordedStepFiles, rewindPreview, stepFiles } from "./review";
import {
  SessionWatch,
  STRIP_MAX,
  type BackgroundNotice,
  type StripEntry,
  type WatchContext,
} from "./sessionWatch";
import { DEFAULT_STUCK, StuckDetector, type StuckFinding, type StuckSettings } from "./stuck";
import { MAX_SUBAGENTS, SubagentTracker } from "./subagents";
import { displayTitle, isUsableTitle } from "./titles";
import { contextBreakdown, CostLedger, costBreakdown } from "./usage";
import { OpenCodeHttpError, sameDirectory, type FoundFile, type OpenCodeClient } from "../opencode/client";
import {
  describeSensitive,
  EventNormalizer,
  historyToEvents,
  messageEvents,
  type NormalizedEnvelope,
} from "../opencode/events";
import type {
  CommandInfo,
  AccountStatus,
  AgentOption,
  ApprovalView,
  AsideView,
  BudgetLevel,
  BudgetView,
  ContextAttachment,
  ContextBreakdown,
  CostBreakdown,
  FileChange,
  RewindPreview,
  FormAnswer,
  GoalState,
  GoalView,
  HistoryView,
  InboxDelivery,
  ModelOption,
  PendingInboxItem,
  PermissionDecision,
  McpServerInfo,
  ProvidersView,
  QuotaView,
  SavedPermission,
  SessionSummary,
  SkillOption,
  StripStatus,
  StripTab,
  StuckView,
  SubagentView,
  TokenUsage,
  TranscriptItem,
  UiEvent,
  UsageInfo,
  UsageStats,
} from "../shared/model";
import { categorize, describeTool } from "../shared/tools";
import { stampTime, Transcript } from "../shared/transcript";
import {
  APPROVAL_MODES,
  classifyRules,
  KNOWN_ACTIONS,
  presetRules,
  sameRule,
  sameRules,
  type ApprovalMode,
  type PermissionRule,
} from "../shared/approval";

export interface KeyValueStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

export interface ControllerLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

export interface ControllerSink {
  onEvents(events: UiEvent[]): void;
  onTranscriptReset(items: TranscriptItem[]): void;
  onStateChanged(): void;
  /** Live task milestones (never emitted for replayed history). */
  onTaskNotice?(notice: TaskNotice): void;
  /** Full transcript of the subagent conversation the user opened (empty while it loads). */
  onSubagentTranscript?(sessionID: string, items: TranscriptItem[]): void;
  /** Live events of the subagent conversation the user opened. */
  onSubagentEvents?(sessionID: string, events: UiEvent[]): void;
  /** The side question (`/btw`) changed: opened, streamed, answered or closed (null). */
  onAsideChanged?(aside: AsideView | null): void;
  /** An MCP server of the open folder connected, failed or needs a sign-in (from any client). */
  onMcpChanged?(): void;
}

/** What the sidebar shows for the Current / Last Task. */
export interface TaskView {
  id: string;
  label: "current" | "last";
  summary: string;
  status: TaskStatus | "waiting" | null;
  steer: string | null;
  next: { summary: string; more: number } | null;
  chars: number;
  lines: number;
}

export interface ControllerDefaults {
  model: string;
  agent: string;
  /** Budget level used when the workspace has no remembered choice. */
  budgetLevel?: BudgetLevel;
  budget?: BudgetSettings;
  /**
   * OpenCode ends a run at its agent's `steps`. True: the task goes on in a new run while
   * Budget Guard has room (or is off), so its limit is the one that counts.
   */
  continuePastAgentSteps?: boolean;
  /** Warn when the context window is this full (0–100; 0 disables). */
  contextWarnPercent?: number;
  /** Localized UI strings for controller-generated messages. */
  strings?: Partial<ControllerStrings>;
  /** When the agent counts as stuck; null turns the check off. Defaults to DEFAULT_STUCK. */
  stuck?: StuckSettings | null;
}

export interface ControllerStrings {
  budgetWarning: string;
  budgetStopped: string;
  /** The limit is reached while a file is being written: the agent stops once it is. */
  budgetStopping: (file: string) => string;
  budgetStoppedAfter: (file: string) => string;
  contextWarning: (percent: number) => string;
  /** The run ended at the agent's own step limit and goes on; `of`: Budget Guard's limit, null for none. */
  agentStepsContinued: (agent: string, cap: number, done: number, of: number | null) => string;
  agentStepsStopped: (agent: string, cap: number) => string;
}

const EN_STRINGS: ControllerStrings = {
  budgetWarning: "Task budget is nearly exhausted.",
  budgetStopped: "Task budget reached. The agent was stopped.",
  budgetStopping: (f) => `Task budget reached. Stopping once ${f} is written.`,
  budgetStoppedAfter: (f) => `Task budget reached. Stopped after finishing ${f}.`,
  contextWarning: (p) => `The context window is ${p}% full. Consider starting a new session.`,
  agentStepsContinued: (agent, cap, done, of) =>
    `OpenCode ends a ${agent} run after ${cap} steps. Continuing the task (${of === null ? `${done} steps so far` : `${done} of ${of} steps`}).`,
  agentStepsStopped: (agent, cap) =>
    `${agent} stopped at its limit of ${cap} steps, set in OpenCode's config (the agent's "steps"). Budget Guard cannot raise it.`,
};

/** Agent-attributed changes from OpenCode's session snapshots. */
export type AgentChanges =
  { status: "none" } | { status: "ok"; files: FileChange[] } | { status: "unavailable"; reason: string };

export const HISTORY_LIMIT = 400;
/** Most messages "Load earlier messages" brings in for one session. */
export const MAX_HISTORY = 2000;
/** Workspace-state key of the side-question sessions not deleted yet. */
export const ASIDES_KEY = "opencodeSidecar.asides";
/** Workspace-state key of the titles the user gave sessions, by session id. */
export const TITLES_KEY = "opencodeSidecar.titles";
const MAX_TITLES = 200;
/** Messages read back to find what a rewind would revert (the history's tail). */
const MAX_REWIND_MESSAGES = 2000;

/** The files a session's steps changed (`pathKey`), up to the message last read. */
interface StepRecord {
  seen: string | null;
  files: Set<string>;
  /** At least one step has a snapshot; without any, nothing can be said. */
  recorded: boolean;
  /** Read after the session had finished, so it need not be read again. */
  done: boolean;
}

interface ChangesCache {
  id: string;
  first: string | null;
  steps: Map<string, StepRecord>;
}
/** What a side question asks the model, around the question itself. */
export const ASIDE_PREFIX =
  "Side question, asked while you work. Answer it briefly from what you already know about this conversation and the code. Do not change files, run commands or continue the task.\n\n";
/** Sent back when a side question's agent asks for a permission. */
const ASIDE_REJECT = "This is a side question: answer without running tools or changing files.";
const ASIDE_MAX_ANSWER = 20_000;
const SESSION_LIST_LIMIT = 30;

export function contextTokens(t: TokenUsage): number {
  return t.input + t.cacheRead + t.cacheWrite + t.output;
}

export function friendlyError(e: unknown, fallback: string): string {
  if (e instanceof OpenCodeHttpError) {
    if (e.status === 401) return "OpenCode rejected the connection credentials.";
    if (e.status === 404) return `${fallback} (not found).`;
    return `${fallback}: ${e.message}`;
  }
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"))
    return `${fallback}: OpenCode did not respond in time.`;
  if (e instanceof TypeError) return `${fallback}: could not reach OpenCode.`;
  return fallback + ".";
}

/** What started a run, so Retry can start it again. */
type RunStart = { payload: PromptPayload } | { command: string; text: string };

/** How a step finishes when no other follows it; "tool-calls" means the run goes on. */
const FINAL_STEP = new Set(["stop", "length", "error"]);

export class SessionController {
  readonly transcript = new Transcript();
  directory: string | null = null;
  models: ModelOption[] | null = null;
  agents: AgentOption[] | null = null;
  /** Account / provider connection evidence; null = not checked yet or could not be checked. */
  account: AccountStatus | null = null;
  /** OpenCode's active providers (which integration holds each one's sign-in); null = unknown. */
  providers: ProviderEntry[] | null = null;
  /**
   * The last failed run's message by integration id, for errors a new sign-in or another
   * model fixes. Kept until the provider is connected again.
   */
  readonly providerErrors = new Map<string, string>();
  /** True while the model/agent catalog for the current folder is loading. */
  catalogLoading = false;
  /** The catalog for the current folder has been published at least once. */
  catalogLoaded = false;
  selectedModel: string | null = null;
  selectedAgent: string | null = null;
  /** Selected variant for the selected model; null = model default. */
  selectedVariant: string | null = null;
  sessions: SessionSummary[] = [];
  current: SessionSummary | null = null;
  busy = false;
  stopping = false;
  /** Agent changes for the whole session (snapshot attribution). */
  agentChanges: AgentChanges = { status: "none" };
  /** Steering/queued messages OpenCode has accepted but not yet delivered. */
  pending: PendingInboxItem[] = [];
  /** Completed agent steps in this session. */
  steps = 0;
  readonly budget: BudgetTracker;
  private patches = new Map<string, { patch: string; status: FileChange["status"] }>();
  /** Bumped whenever the agent's patches change, so the review recomputes its hunks only then. */
  changesVersion = 0;
  private lastStep: { tokens: TokenUsage; modelKey: string | null; at: number | null } | null = null;
  /** OpenCode's slash commands for the open folder. */
  commands: CommandInfo[] = [];
  /** Sessions with an execution in progress, from OpenCode's active list and the event stream. */
  private running = new Set<string>();
  /** Subagents and skills a prompt can mention with `@`. */
  mentionAgents: AgentOption[] = [];
  skills: SkillOption[] = [];
  /** Archived sessions, loaded when the history's Archived view opens; null until then. */
  archivedSessions: SessionSummary[] | null = null;
  private sessionCost: number | null = null;
  /** The open session's steps by model and agent. */
  private ledger = new CostLedger();
  /** OpenCode Go and Console limits; null when OpenCode reports none. */
  quota: QuotaView | null = null;
  private quotaAt = 0;
  /**
   * A Budget Guard stop held back while the agent writes files: the card it updates, the
   * edit calls it waits for and the files they write. The run is interrupted once they finish.
   */
  private budgetDrain: {
    id: string;
    tools: Set<string>;
    file: string;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private contextWarned = false;
  private lastStart: RunStart | null = null;
  /** Prompts sent while the agent worked, by inbox id: a queued one starts a run later. */
  private waitingPayloads = new Map<string, PromptPayload>();
  /** Set while a prompt that starts a run is on its way to OpenCode. */
  private starting: object | null = null;
  /** Bumped when another session (or none) is shown, so late answers for the old one are dropped. */
  private viewSeq = 0;
  /**
   * A session being loaded, with the events that arrived meanwhile: the loaded state may be
   * older than they are. `busy` is what they say about its run, null when nothing.
   */
  private load: {
    id: string;
    events: Array<Pick<NormalizedEnvelope, "sessionID" | "events" | "parentID" | "created">>;
    busy: boolean | null;
  } | null = null;
  private deliveredEarly = new Set<string>();
  /**
   * Prompts and commands sent while idle that OpenCode has accepted but not yet delivered.
   * OpenCode drops such a message (it is never stored) when the session is interrupted
   * before the delivery, so Stop waits for it first.
   */
  private undelivered = new Set<string>();
  /**
   * Subagent sessions started (directly or through other subagents) by the open session.
   * Their progress is summarized for the subagent cards; their permission requests and
   * questions block the open session's run, so they are shown in its conversation.
   */
  private readonly subagents: SubagentTracker;
  /** Subagent conversation the user opened, kept in its own transcript. */
  private viewer: { id: string; transcript: Transcript; loading: boolean } | null = null;
  private viewerToken = 0;
  private titleCache = new Map<string, string | null>();
  private firstUserText: string | null = null;
  private readonly normalizer = new EventNormalizer();
  private sessionsTimer: ReturnType<typeof setTimeout> | undefined;
  private changesTimer: ReturnType<typeof setTimeout> | undefined;
  private stopTimer: ReturnType<typeof setTimeout> | undefined;
  /** Reloads the open session after a rewind made elsewhere. */
  private revertTimer: ReturnType<typeof setTimeout> | undefined;
  /** Sidecar's own rewind is running (it reloads by itself). */
  private rewinding = false;
  /** Retries the command list while a fresh OpenCode instance is still starting. */
  private commandsTimer: ReturnType<typeof setTimeout> | undefined;
  private loadToken = 0;
  private errorSeq = 0;
  private budgetSeq = 0;
  private disposed = false;
  /** Current / last task (see src/core/currentTask.ts). */
  task: TaskRecord | null = null;
  /** True between session.execution.started and its idle marker (from OpenCode events). */
  private execActive = false;
  private execSeq = 0;
  /** The run going on now: its steps, those since the last user message, and its agent. */
  private run = { steps: 0, sinceUser: 0, agent: null as string | null };
  /** This window started the run, so it (and no other window) may continue it. */
  private ownRun = false;
  private taskStopReason: "budget" | null = null;
  /** Whether a pending inbox item will start a new task when delivered. */
  private pendingStartsTask = new Map<string, boolean>();
  private notified = new Set<string>();
  /** Folder whose catalog is currently being loaded (guards against duplicate reloads). */
  private loadingDirectory: string | null = null;
  private catalogGeneration = 0;
  /** Bumped by every user selection, so a catalog load that raced with it keeps the choice. */
  private selectionVersion = 0;
  private catalogTimer: ReturnType<typeof setTimeout> | undefined;
  private catalogRefresh: Promise<void> | null = null;
  private catalogRefreshAgain = false;
  /** Controller-generated events (budget/context) raised while applying a batch; flushed after it. */
  private deferred: UiEvent[] = [];
  /**
   * The side question (`/btw`): a copy of the open session (or a new one) that only the
   * aside card shows. `parts` holds the current answer's text parts in order; `main` is
   * the session it was asked from (null for a new session not created yet).
   */
  private aside:
    | (AsideView & { id: string | null; main: string | null; token: number; parts: Map<string, string> })
    | null = null;
  private asideToken = 0;
  /** Side-question sessions (and their subagents) not deleted yet: never listed in History. */
  private readonly asideIds = new Set<string>();
  /** The session strip and the sessions working in the background (see src/core/sessionWatch.ts). */
  private readonly watch = new SessionWatch();
  /** Strip sessions missing from the listed ones (older than the list goes back); null while loading. */
  private stripSessions = new Map<string, SessionSummary | null>();
  /** Background sessions whose pending requests were read during their current run. */
  private scanned = new Set<string>();
  /** Every agent's permission rules for the folder (approval modes are fitted to them); null until loaded. */
  agentRules: Record<string, PermissionRule[]> | null = null;
  /** The approval mode picked for the next session while none is open ("this session" scope). */
  private nextMode: ApprovalMode | "default" | null = null;
  /** The mode Sidecar last applied per session: on Plan, Ask and Balanced are the same rules. */
  private modeHints = new Map<string, ApprovalMode>();
  private approvalBusy = false;
  /** Actions of the folder's saved rules, for the rule editor's picker. */
  private savedActions: string[] = [];
  /**
   * The open session's goal: OpenCode's goal plugin's (`live`), or, while its RPC cannot be
   * reached, the objective and rounds read from the goal's notices in the history.
   */
  private goal: { state: GoalState; live: boolean } | null = null;
  private goalToken = 0;
  /** MCP servers added from Sidecar for this OpenCode run, by folder. */
  private readonly mcpAdded = new Map<string, Set<string>>();
  /** Loops and stalls of the open session and its subagents (see src/core/stuck.ts). */
  private readonly stuck: StuckDetector;
  /** The open session's stuck card while it shows. */
  private stuckCard: string | null = null;
  private stuckSeq = 0;
  private stuckTimer: ReturnType<typeof setInterval> | undefined;
  /** How many of the open session's newest messages are loaded, and whether it has earlier ones. */
  private historyLimit = HISTORY_LIMIT;
  private historyMore = false;
  private historyLoading = false;
  /** Why the open session's messages could not be read; it is read-only until a retry works. */
  private historyError: string | null = null;
  /** Stored messages shown as unreadable rows, by message id, for Open raw JSON. */
  private readonly unreadable = new Map<string, unknown>();

  constructor(
    private readonly client: OpenCodeClient,
    private readonly store: KeyValueStore,
    private readonly sink: ControllerSink,
    private readonly log: ControllerLog,
    private readonly defaults: () => ControllerDefaults,
    private readonly timing: {
      debounceMs: number;
      stopCheckMs: number;
      modelRetryMs: number;
      catalogDebounceMs?: number;
      /** How long a Budget Guard stop waits for running edits to finish. */
      budgetDrainMs?: number;
      /** How long a saved agent file may take to show in OpenCode's list, and how often to look. */
      agentWaitMs?: number;
      agentPollMs?: number;
      /** How long to wait before asking OpenCode's goal plugin again. */
      goalRetryMs?: number;
      /** How often an MCP server's state is read while it connects after a sign-in. */
      mcpPollMs?: number;
      /** How long Stop waits for a prompt just sent to be delivered before interrupting. */
      deliveryWaitMs?: number;
      /** How often busy sessions are checked for a stall. */
      stuckCheckMs?: number;
      /** Clock for subagent timing and the stall check (tests). */
      now?: () => number;
    } = { debounceMs: 400, stopCheckMs: 15_000, modelRetryMs: 1500 },
  ) {
    this.subagents = new SubagentTracker(timing.now ?? Date.now);
    this.budget = new BudgetTracker(() => {
      const d = this.defaults();
      return (
        d.budget ?? {
          presets: {
            small: { maxCost: 0.1, maxSteps: 20 },
            medium: { maxCost: 0.3, maxSteps: 50 },
            large: { maxCost: 1, maxSteps: 120 },
            custom: { maxCost: 0.5, maxSteps: 80 },
          },
          warnAt: 0.8,
        }
      );
    });
    this.budget.level = this.defaults().budgetLevel ?? "off";
    for (const id of this.store.get<string[]>(ASIDES_KEY) ?? []) this.asideIds.add(id);
    this.stuck = new StuckDetector(() => {
      const s = this.defaults().stuck;
      return s === null ? { repeats: 0, stallMs: 0 } : (s ?? DEFAULT_STUCK);
    });
    this.stuckTimer = setInterval(() => this.checkStalls(), timing.stuckCheckMs ?? 15_000);
    // The check never keeps the extension host (or a test run) alive by itself.
    (this.stuckTimer as { unref?: () => void }).unref?.();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.sessionsTimer);
    clearTimeout(this.changesTimer);
    clearTimeout(this.stopTimer);
    clearTimeout(this.catalogTimer);
    clearTimeout(this.revertTimer);
    clearTimeout(this.commandsTimer);
    clearInterval(this.stuckTimer);
  }

  /**
   * Reloads OpenCode's commands for the folder. A fresh OpenCode instance answers
   * with an empty list until it has started, so an empty answer is retried twice.
   */
  async refreshCommands(attempt = 0): Promise<void> {
    const dir = this.directory;
    if (!dir) return;
    clearTimeout(this.commandsTimer);
    const list = await this.client.listCommands(dir).catch(() => null);
    if (this.disposed || dir !== this.directory) return;
    if (list && JSON.stringify(list) !== JSON.stringify(this.commands)) {
      this.commands = list;
      this.sink.onStateChanged();
    }
    if ((!list || list.length === 0) && attempt < 2)
      this.commandsTimer = setTimeout(() => void this.refreshCommands(attempt + 1), 2000 * (attempt + 1));
  }

  private strings(): ControllerStrings {
    return { ...EN_STRINGS, ...(this.defaults().strings ?? {}) };
  }

  usage(contextLimitFallback = true): UsageInfo | null {
    const step = this.lastStep;
    const tokens = step ? contextTokens(step.tokens) : null;
    const modelKey = step?.modelKey ?? (contextLimitFallback ? this.selectedModel : null);
    const limit = this.models?.find((m) => m.key === modelKey)?.contextLimit ?? null;
    if (tokens === null && this.sessionCost === null) return null;
    const t = step?.tokens;
    const fed = t ? t.input + t.cacheRead + t.cacheWrite : 0;
    return {
      contextTokens: tokens,
      contextLimit: tokens === null ? null : limit,
      cost: this.sessionCost,
      cacheHit: t && fed > 0 ? t.cacheRead / fed : null,
      lastStepAt: step?.at ?? null,
      cached: !!t && t.cacheRead + t.cacheWrite > 0,
    };
  }

  budgetView(): BudgetView {
    return this.budget.view();
  }

  /** The open session's costs by model and by agent, subagents included. */
  costs(): CostBreakdown | null {
    return costBreakdown(this.ledger, this.sessionCost, this.subagents.costs());
  }

  /** What fills the open session's context, from the messages OpenCode builds it from. */
  async contextBreakdown(): Promise<ContextBreakdown | null> {
    if (!this.current) return null;
    const messages = await this.client.sessionContext(this.current.id);
    const u = this.usage();
    return contextBreakdown(messages, u?.contextTokens ?? null, u?.contextLimit ?? null);
  }

  /** Usage in the open folder's project since local midnight. */
  async usageToday(now = new Date()): Promise<UsageStats | null> {
    if (!this.directory) return null;
    const project = await this.client.projectId(this.directory).catch(() => null);
    if (!project) return null;
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    return this.client.usageStats({ from: midnight, projectID: project });
  }

  /** Reads the usage limits again after a task, at most once a minute. */
  private async refreshQuota(): Promise<void> {
    const dir = this.directory;
    if (!dir || Date.now() - this.quotaAt < 60_000) return;
    this.quotaAt = Date.now();
    try {
      const quota = await this.client.usageLimits(dir);
      if (dir !== this.directory) return;
      if (JSON.stringify(quota) !== JSON.stringify(this.quota)) {
        this.quota = quota;
        this.sink.onStateChanged();
      }
    } catch (e) {
      this.log.warn(`Reading usage limits failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Title shown for the current session (OpenCode's when usable, else a local fallback). */
  currentTitle(): string | null {
    if (!this.current) return null;
    if (this.titledByUser(this.current)) return this.current.title;
    return displayTitle(this.current.title, this.firstUserText ?? this.firstTranscriptUserText());
  }

  /** The user gave the session this title in Sidecar: it is shown as it is, never "cleaned up". */
  private titledByUser(s: SessionSummary | null | undefined): boolean {
    return !!s && this.store.get<Record<string, string>>(TITLES_KEY)?.[s.id] === s.title;
  }

  private firstTranscriptUserText(): string | null {
    const u = this.transcript.items.find((i) => i.kind === "user");
    return u?.kind === "user" ? u.text : null;
  }

  /** Session list with cleaned-up titles. Bad titles get a fallback fetched lazily. */
  displaySessions(): SessionSummary[] {
    return this.sessions.map((session) => {
      const working = this.running.has(session.id) || (session.id === this.current?.id && this.busy);
      const s = working ? { ...session, running: true } : session;
      if (isUsableTitle(s.title) || this.titledByUser(s)) return s;
      if (s.id === this.current?.id) return { ...s, title: this.currentTitle() ?? "Untitled session" };
      if (!this.titleCache.has(s.id)) {
        this.titleCache.set(s.id, null);
        this.client
          .firstUserText(s.id)
          .then((t) => {
            this.titleCache.set(s.id, t);
            this.sink.onStateChanged();
          })
          .catch(() => undefined);
      }
      return { ...s, title: displayTitle(s.title, this.titleCache.get(s.id)) };
    });
  }

  // ---------------------------------------------------------------- catalog

  /** Switches to a workspace directory: loads models, agents and sessions for it. */
  async setDirectory(directory: string | null): Promise<void> {
    // Same folder: nothing to do if its catalog is loaded or still loading.
    if (this.directory === directory && (this.models !== null || this.loadingDirectory === directory)) return;
    // A side question belongs to the folder it was asked in.
    if (this.aside) void this.closeAside();
    // A session of the old folder still loading must not open in this one.
    this.loadToken++;
    this.load = null;
    this.directory = directory;
    this.loadingDirectory = directory;
    this.clearSession();
    this.sessions = [];
    this.models = null;
    this.agents = null;
    this.account = null;
    this.providers = null;
    this.archivedSessions = null;
    this.catalogLoaded = false;
    this.watch.reset(this.store.get<StripEntry[]>(this.key("strip")));
    this.stripSessions.clear();
    this.scanned.clear();
    this.agentRules = null;
    this.nextMode = null;
    this.savedActions = [];
    const remembered = this.store.get<BudgetLevel>(this.key("budget"));
    this.budget.setLevel(remembered ?? this.defaults().budgetLevel ?? "off");
    this.sink.onStateChanged();
    if (!directory) {
      this.loadingDirectory = null;
      return;
    }
    try {
      await Promise.all([this.loadCatalog(), this.refreshSessions()]);
    } finally {
      if (this.loadingDirectory === directory) this.loadingDirectory = null;
    }
    if (this.directory !== directory) return;
    const rememberedSession = this.store.get<string>(this.key("session"));
    if (rememberedSession && this.sessions.some((s) => s.id === rememberedSession))
      await this.openSession(rememberedSession);
  }

  private key(kind: "model" | "agent" | "session" | "budget" | "strip" | "approval"): string {
    return `opencodeSidecar.${kind}:${this.directory ?? ""}`;
  }

  private variantKey(modelKey: string): string {
    return `opencodeSidecar.variant:${this.directory ?? ""}:${modelKey}`;
  }

  /**
   * Loads models, agents and account status for the current folder. With `keepSelection`
   * (a refresh), the current model, variant and agent stay selected while they still exist.
   */
  async loadCatalog(options: { keepSelection?: boolean } = {}): Promise<void> {
    const dir = this.directory;
    if (!dir) return;
    const generation = ++this.catalogGeneration;
    const selection = this.selectionVersion;
    this.catalogLoading = true;
    this.sink.onStateChanged();
    try {
      const accountP = this.client.accountStatus(dir).catch((e: unknown) => {
        this.log.error("Checking OpenCode connections failed", e);
        return null;
      });
      let models: ModelOption[] | null;
      let cold = false;
      try {
        models = await this.client.listModels(dir);
        cold = models.length === 0;
        // A location that OpenCode has not loaded yet briefly reports no models. Refreshes
        // (after the first load) report what OpenCode lists right away.
        const retries = options.keepSelection ? 0 : 2;
        for (let i = 0; i < retries && models.length === 0; i++) {
          await delay(this.timing.modelRetryMs);
          models = await this.client.listModels(dir);
        }
      } catch (e) {
        this.log.error("Loading models failed", e);
        models = null;
      }
      let agents: AgentOption[] | null;
      try {
        agents = await this.client.listAgents(dir);
      } catch (e) {
        this.log.error("Loading agents failed", e);
        agents = null;
      }
      const [commands, mentionAgents, skills, agentRules, providers] = await Promise.all([
        this.client.listCommands(dir).catch((e: unknown) => {
          this.log.warn(`Loading commands failed: ${e instanceof Error ? e.message : String(e)}`);
          return [] as CommandInfo[];
        }),
        this.client.listSubagents(dir).catch(() => [] as AgentOption[]),
        this.client.listSkills(dir).catch(() => [] as SkillOption[]),
        this.client.agentRules(dir).catch((e: unknown) => {
          this.log.warn(
            `Loading agent permission rules failed: ${e instanceof Error ? e.message : String(e)}`,
          );
          return null;
        }),
        this.client.listProviders(dir).catch(() => null),
      ]);
      // A location that is still loading also lists no integrations, which reads as signed
      // out: a signed-in user would be offered the sign-in. Read again once it has loaded.
      const account = cold
        ? await this.client.accountStatus(dir).catch((e: unknown) => {
            this.log.error("Checking OpenCode connections failed", e);
            return null;
          })
        : await accountP;
      const quota = await this.client.usageLimits(dir).catch((e: unknown) => {
        this.log.warn(`Reading usage limits failed: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      });
      const picked = await this.pickDefaults(dir, models ?? [], agents ?? []);
      if (dir !== this.directory || generation !== this.catalogGeneration || this.disposed) return;
      // Publish the catalog and the defaults together, so a selection made by the user can
      // never be overwritten by defaults that were still being resolved.
      const keep = options.keepSelection || selection !== this.selectionVersion;
      const prevModel = keep && models?.some((m) => m.key === this.selectedModel) ? this.selectedModel : null;
      const prevAgent = keep && agents?.some((a) => a.id === this.selectedAgent) ? this.selectedAgent : null;
      const prevVariant = this.selectedVariant;
      this.models = models;
      this.agents = agents;
      this.commands = commands;
      this.mentionAgents = mentionAgents;
      this.skills = skills;
      // A folder OpenCode has not loaded yet lists no agents: keep what is known.
      if (agentRules && Object.keys(agentRules).length) this.agentRules = agentRules;
      if (!commands.length) this.commandsTimer = setTimeout(() => void this.refreshCommands(1), 2000);
      this.account = account;
      if (providers) this.providers = providers;
      this.quota = quota;
      this.quotaAt = Date.now();
      this.catalogLoaded = true;
      this.selectedModel = prevModel ?? picked.model;
      const variants = models?.find((m) => m.key === this.selectedModel)?.variants ?? [];
      this.selectedVariant =
        prevModel && (prevVariant === null || variants.includes(prevVariant))
          ? prevVariant
          : this.rememberedVariant(this.selectedModel);
      this.selectedAgent = prevAgent ?? picked.agent;
    } finally {
      if (generation === this.catalogGeneration) this.catalogLoading = false;
      this.sink.onStateChanged();
    }
  }

  /** Re-checks models, agents and account status without touching the open session. */
  async refreshCatalog(): Promise<void> {
    clearTimeout(this.catalogTimer);
    if (!this.directory) return;
    // Refreshes requested while one is running are coalesced into one more run, so frequent
    // triggers (events, the sign-in poll) can never keep superseding each other.
    if (this.catalogRefresh) {
      this.catalogRefreshAgain = true;
      return this.catalogRefresh;
    }
    this.catalogRefresh = (async () => {
      try {
        do {
          this.catalogRefreshAgain = false;
          await this.loadCatalog({ keepSelection: true });
        } while (this.catalogRefreshAgain && !this.disposed);
      } finally {
        this.catalogRefresh = null;
      }
    })();
    return this.catalogRefresh;
  }

  /** OpenCode reports provider / model / integration changes, e.g. after `opencode auth login`. */
  private scheduleCatalogRefresh(): void {
    clearTimeout(this.catalogTimer);
    this.catalogTimer = setTimeout(() => void this.refreshCatalog(), this.timing.catalogDebounceMs ?? 1000);
  }

  private async pickDefaults(
    dir: string,
    models: ModelOption[],
    agents: AgentOption[],
  ): Promise<{ model: string | null; agent: string | null }> {
    const d = this.defaults();
    const has = (k: string | null | undefined): k is string => !!k && models.some((m) => m.key === k);
    let model: string | null = this.store.get<string>(this.key("model")) ?? null;
    if (!has(model)) model = has(d.model) ? d.model : null;
    if (!model) {
      try {
        const def = await this.client.defaultModel(dir);
        if (has(def)) model = def;
      } catch {
        // fall through
      }
    }
    if (!model && models.length) model = models[0].key;

    const hasAgent = (a: string | null | undefined): a is string => !!a && agents.some((x) => x.id === a);
    let agent: string | null = this.store.get<string>(this.key("agent")) ?? null;
    if (!hasAgent(agent))
      agent = hasAgent(d.agent) ? d.agent : hasAgent("build") ? "build" : (agents[0]?.id ?? null);
    return { model, agent };
  }

  /** Last valid variant remembered for this workspace + model, or null (model default). */
  private rememberedVariant(modelKey: string | null): string | null {
    if (!modelKey) return null;
    const model = this.models?.find((m) => m.key === modelKey);
    const v = this.store.get<string>(this.variantKey(modelKey));
    return v && model?.variants.includes(v) ? v : null;
  }

  async refreshSessions(): Promise<void> {
    const dir = this.directory;
    if (!dir) return;
    try {
      const [sessions, active] = await Promise.all([
        this.client.listSessions(dir, SESSION_LIST_LIMIT),
        this.client.activeSessions().catch(() => null),
      ]);
      if (dir !== this.directory) return;
      // A side question's session is a fork, which OpenCode lists like any other.
      this.sessions = sessions.filter((s) => !this.asideIds.has(s.id));
      if (active) this.running = active;
      if (this.current) {
        const fresh = sessions.find((s) => s.id === this.current?.id);
        if (fresh) this.current = { ...fresh, cost: fresh.cost ?? this.current.cost };
      }
      if (this.archivedSessions) this.archivedSessions = await this.listArchived(dir);
      this.sink.onStateChanged();
      void this.scanBackground();
    } catch (e) {
      this.log.error("Listing sessions failed", e);
    }
  }

  private async listArchived(dir: string): Promise<SessionSummary[]> {
    return this.client.listSessions(dir, SESSION_LIST_LIMIT, true).catch((e: unknown) => {
      this.log.error("Listing archived sessions failed", e);
      return [];
    });
  }

  /** Loads this folder's archived sessions for the history's Archived view. */
  /** The MCP servers OpenCode has for the open folder. */
  async mcpServers(): Promise<McpServerInfo[]> {
    const dir = this.directory;
    if (!dir) return [];
    const list = await this.client.listMcpServers(dir);
    const added = this.mcpAdded.get(dir);
    // A server Sidecar added that OpenCode no longer lists (a reload, a restart) is forgotten.
    if (added) for (const n of added) if (!list.some((m) => m.name === n)) added.delete(n);
    return list.map((m) => (added?.has(m.name) ? { ...m, runtime: true } : m));
  }

  /** Connects (or retries) an MCP server for this OpenCode run. */
  async connectMcp(name: string): Promise<void> {
    if (!this.directory) return;
    await this.client.connectMcp(this.directory, name);
    this.log.info(`Connected MCP server ${name}`);
  }

  /** Disconnects an MCP server until it is connected again. */
  async disconnectMcp(name: string): Promise<void> {
    if (!this.directory) return;
    await this.client.disconnectMcp(this.directory, name);
    this.log.info(`Disconnected MCP server ${name}`);
  }

  /** Adds an MCP server for this OpenCode run only (nothing is written to OpenCode's config). */
  async addMcp(name: string, target: string): Promise<void> {
    const dir = this.directory;
    if (!dir) throw new Error("Open a folder first.");
    const parsed = parseMcpTarget(target);
    if (!parsed.ok) throw new Error(parsed.error);
    const taken = (await this.client.listMcpServers(dir)).map((m) => m.name);
    const bad = mcpNameError(name, taken);
    if (bad) throw new Error(bad);
    await this.client.addMcp(dir, name, parsed.config);
    let added = this.mcpAdded.get(dir);
    if (!added) this.mcpAdded.set(dir, (added = new Set()));
    added.add(name);
    this.log.info(`Added MCP server ${name} for this OpenCode run (${parsed.config.type})`);
  }

  /** Leaves an MCP server out until OpenCode restarts or reloads its config. */
  async removeMcp(name: string): Promise<void> {
    const dir = this.directory;
    if (!dir) return;
    await this.client.removeMcp(dir, name);
    this.mcpAdded.get(dir)?.delete(name);
    this.log.info(`Removed MCP server ${name} for this OpenCode run`);
  }

  /**
   * Signs in to an MCP server that needs it: OpenCode lists the server with the integration
   * it signs in through, so this is the providers' OAuth flow (open the page OpenCode
   * returns, poll until done). Then the server is connected again and its state polled
   * until it settles. `failed` when the server has no sign-in OpenCode offers.
   */
  async authenticateMcp(name: string, ui: ConnectUi): Promise<ConnectOutcome> {
    const dir = this.directory;
    if (!dir) return { kind: "failed", message: "Open a folder first." };
    const server = (await this.client.listMcpServers(dir)).find((m) => m.name === name);
    if (!server) return { kind: "failed", message: `OpenCode no longer lists ${name}.` };
    if (!server.integrationID) return { kind: "failed", message: `OpenCode offers no sign-in for ${name}.` };
    let integration: IntegrationInfo;
    try {
      integration = await this.client.getIntegration(dir, server.integrationID);
    } catch (e) {
      return { kind: "failed", message: friendlyError(e, "OpenCode could not start the sign-in") };
    }
    const outcome = await connectIntegration(this.client, dir, integration, ui);
    if (outcome.kind !== "connected") return outcome;
    try {
      await this.client.connectMcp(dir, name);
    } catch (e) {
      this.log.warn(
        `Connecting ${name} after its sign-in failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const every = this.timing.mcpPollMs ?? 500;
    let status: McpServerInfo["status"] | undefined;
    for (let i = 0; i < 20 && !this.disposed; i++) {
      const now = (await this.client.listMcpServers(dir).catch(() => [])).find((m) => m.name === name);
      status = now?.status;
      if (status === "connected") break;
      if (status === "failed") return { kind: "failed", message: now?.error ?? "It could not connect." };
      await delay(every);
    }
    if (status === "needs_auth")
      return { kind: "failed", message: "OpenCode still reports that it needs a sign-in." };
    this.log.info(`Signed in to MCP server ${name}`);
    return outcome;
  }

  /** OpenCode's integrations for the open folder (every provider it can connect). */
  async integrations(): Promise<IntegrationInfo[]> {
    if (!this.directory) throw new Error("Open a folder first.");
    return this.client.listIntegrations(this.directory);
  }

  /** The Providers panel: connected providers with their state, and the ones to connect. */
  async providersView(busy: ProvidersView["busy"] = null): Promise<ProvidersView> {
    const dir = this.directory;
    if (!dir) throw new Error("Open a folder first.");
    const [integrations, providers] = await Promise.all([
      this.client.listIntegrations(dir),
      this.client.listProviders(dir).catch(() => this.providers),
    ]);
    if (providers) this.providers = providers;
    return deriveProviders({
      integrations,
      providers,
      models: this.models,
      errors: this.providerErrors,
      busy,
    });
  }

  /**
   * Connects a provider, or signs in to it again (`reauth`), through OpenCode's own flow.
   * A success forgets its last error and reloads the catalog. `onName` hears the provider's name.
   */
  async connectProvider(
    id: string,
    ui: ConnectUi,
    reauth = false,
    onName?: (name: string) => void,
  ): Promise<ConnectOutcome> {
    const dir = this.directory;
    if (!dir) return { kind: "failed", message: "Open a folder first." };
    let integration: IntegrationInfo;
    try {
      integration = await this.client.getIntegration(dir, id);
    } catch (e) {
      return { kind: "failed", message: friendlyError(e, "OpenCode could not find this provider") };
    }
    onName?.(integration.name);
    const now = integration.connections.find((c) => !c.needsAuth) ?? integration.connections[0];
    const prefer = reauth && now && now.method !== "env" ? now.method : undefined;
    const outcome = await connectIntegration(this.client, dir, integration, ui, prefer);
    if (outcome.kind === "connected") {
      this.providerErrors.delete(id);
      this.log.info(`Connected ${id} through OpenCode`);
      await this.refreshCatalog();
    } else if (outcome.kind === "failed") this.log.warn(`Connecting ${id} failed: ${outcome.message}`);
    return outcome;
  }

  /** Removes a provider's stored credentials; returns how many were removed. */
  async disconnectProvider(id: string): Promise<number> {
    const dir = this.directory;
    if (!dir) return 0;
    const integration = await this.client.getIntegration(dir, id);
    let n = 0;
    for (const c of integration.connections) {
      if (c.kind !== "credential" || !c.credentialID) continue;
      await this.client.removeCredential(c.credentialID);
      n++;
    }
    this.providerErrors.delete(id);
    this.log.info(`Disconnected ${id} (${n} credential${n === 1 ? "" : "s"} removed)`);
    await this.refreshCatalog();
    return n;
  }

  /** Has OpenCode reload its config (a provider added to opencode.json), then the catalog. */
  async reloadConfig(): Promise<void> {
    await this.client.reloadConfig();
    // A rebuilt folder briefly lists no models, as on its first load.
    const dir = this.directory;
    for (let i = 0; dir && i < 10; i++) {
      if ((await this.client.listModels(dir).catch(() => [])).length) break;
      await delay(this.timing.modelRetryMs);
    }
    await this.refreshCatalog();
  }

  /** Every agent OpenCode has for the open folder (hidden ones too), for the Agents panel. */
  async agentDetails(): Promise<AgentDetail[]> {
    if (!this.directory) throw new Error("Open a folder first.");
    return this.client.listAgentDetails(this.directory);
  }

  /** OpenCode's config folders for the open folder, and the agents its config documents define. */
  async configSources(): Promise<ConfigSources> {
    if (!this.directory) throw new Error("Open a folder first.");
    return this.client.configSources(this.directory);
  }

  /** OpenCode's project folder for the open folder (where its AGENTS.md lives); null when unknown. */
  async projectDirectory(): Promise<string | null> {
    if (!this.directory) throw new Error("Open a folder first.");
    return this.client.projectDirectory(this.directory).catch(() => null);
  }

  /**
   * Waits for OpenCode's agent list to show a change to an agent file (`ready`). OpenCode
   * 2.4 watches its config folders (a `.opencode/agents` created later too) and lists a
   * changed file within a second or two; when it has not after `agentWaitMs`, OpenCode
   * reloads its config and the list is checked again. The catalog is refreshed either way.
   * Returns whether the list got there.
   */
  async awaitAgents(ready: (list: AgentDetail[]) => boolean): Promise<boolean> {
    const dir = this.directory;
    if (!dir) return false;
    const wait = this.timing.agentWaitMs ?? 6000;
    const every = this.timing.agentPollMs ?? 300;
    const poll = async () => {
      for (const end = Date.now() + wait; ;) {
        const list = await this.client.listAgentDetails(dir).catch(() => null);
        if (list && ready(list)) return true;
        if (Date.now() >= end || this.disposed) return false;
        await delay(every);
      }
    };
    let ok = await poll();
    if (!ok && !this.disposed) {
      this.log.info("OpenCode has not picked up the agent file yet; reloading its config");
      try {
        await this.client.reloadConfig();
        ok = await poll();
      } catch (e) {
        this.log.warn(`Reloading OpenCode's config failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    await this.refreshCatalog();
    return ok;
  }

  /** OpenCode's version and process id (`GET /api/info`). */
  serverInfo(): Promise<{ version: string; pid: number | null }> {
    return this.client.info();
  }

  /** What the setup check needs from OpenCode for the open folder; each part null on failure. */
  async setupFacts(): Promise<{
    integrations: IntegrationInfo[] | null;
    defaultModel: string | null;
    projectID: string | null | undefined;
  }> {
    const dir = this.directory;
    if (!dir) return { integrations: null, defaultModel: null, projectID: undefined };
    const [integrations, defaultModel, projectID] = await Promise.all([
      this.client.listIntegrations(dir).catch(() => null),
      this.client.defaultModel(dir).catch(() => null),
      this.client.projectId(dir).catch(() => undefined),
    ]);
    return { integrations, defaultModel, projectID };
  }

  /** The open folder's "always allow" rules, newest first. */
  async savedPermissions(): Promise<SavedPermission[]> {
    const dir = this.directory;
    if (!dir) return [];
    const project = await this.client.projectId(dir);
    const list = project ? await this.client.listSavedPermissions(project) : [];
    this.savedActions = [...new Set(list.map((r) => r.action).filter(Boolean))];
    return list;
  }

  /** Changes a saved rule's action or pattern (OpenCode refuses one the folder already has). */
  async updateSavedPermission(id: string, change: { action?: string; resource?: string }): Promise<void> {
    await this.client.updateSavedPermission(id, change);
    this.log.info(`Changed a saved permission (${id})`);
  }

  /** Stops always allowing a rule: OpenCode asks again next time. */
  async removeSavedPermission(id: string): Promise<void> {
    await this.client.removeSavedPermission(id);
    this.log.info(`Removed a saved permission (${id})`);
  }

  async loadArchived(): Promise<void> {
    const dir = this.directory;
    if (!dir) return;
    const list = await this.listArchived(dir);
    if (dir !== this.directory) return;
    this.archivedSessions = list;
    this.sink.onStateChanged();
  }

  /**
   * Archives a session (OpenCode keeps it, but leaves it out of the history) or restores
   * it. Archiving the open session starts a new one.
   */
  async setArchived(id: string, archived: boolean): Promise<void> {
    try {
      await this.client.setArchived(id, archived);
      this.log.info(`${archived ? "Archived" : "Restored"} session ${id}`);
    } catch (e) {
      this.log.error("Archiving failed", e);
      const what = archived ? "archive" : "restore";
      this.emit([
        { type: "notice", level: "error", text: friendlyError(e, `Could not ${what} the session`) },
      ]);
      return;
    }
    if (archived) this.dropFromStrip(id);
    if (archived && this.current?.id === id) await this.newSession();
    await this.refreshSessions();
  }

  /** The open session as Markdown, or null when there is nothing to export. */
  exportMarkdown(): string | null {
    if (!this.current || !this.transcript.items.length) return null;
    return sessionMarkdown(this.transcript.items, {
      title: this.currentTitle() ?? "Untitled session",
      exported: Date.now(),
      model: this.selectedModel,
      directory: this.directory,
    });
  }

  /** Deletes a session from OpenCode for good; deleting the open one starts a new session. */
  async deleteSession(id: string): Promise<void> {
    try {
      await this.client.deleteSession(id);
      this.log.info(`Deleted session ${id}`);
    } catch (e) {
      this.log.error("Deleting failed", e);
      this.emit([{ type: "notice", level: "error", text: friendlyError(e, "Could not delete the session") }]);
      return;
    }
    this.dropFromStrip(id);
    if (this.current?.id === id) await this.newSession();
    await this.refreshSessions();
  }

  private scheduleSessionsRefresh(): void {
    clearTimeout(this.sessionsTimer);
    this.sessionsTimer = setTimeout(() => void this.refreshSessions(), this.timing.debounceMs);
  }

  // --------------------------------------------------------------- sessions

  /** `reload`: the same session is read again, so its running task (budget, Stop, Retry) goes on. */
  private clearSession(reload = false): void {
    if (!reload) this.clearRun();
    this.current = null;
    this.busy = false;
    this.agentChanges = { status: "none" };
    this.patches.clear();
    this.changesVersion++;
    this.pending = [];
    this.steps = 0;
    this.lastStep = null;
    this.sessionCost = null;
    this.ledger.reset();
    this.firstUserText = null;
    this.subagents.reset();
    this.viewer = null;
    this.viewerToken++;
    this.task = null;
    this.execActive = false;
    this.pendingStartsTask.clear();
    this.goalToken++;
    this.stuck.reset();
    this.stuckCard = null;
    this.historyLimit = HISTORY_LIMIT;
    this.historyMore = false;
    this.historyError = null;
    this.unreadable.clear();
    this.transcript.reset();
    this.sink.onTranscriptReset([]);
  }

  /** Forgets the open session's run and what the user may do about it: another one is shown. */
  private clearRun(): void {
    this.viewSeq++;
    this.stopping = false;
    this.starting = null;
    this.clearDrain();
    this.contextWarned = false;
    this.lastStart = null;
    this.waitingPayloads.clear();
    this.deliveredEarly.clear();
    this.undelivered.clear();
    this.taskStopReason = null;
    this.ownRun = false;
    this.run = { steps: 0, sinceUser: 0, agent: null };
    this.budget.reset();
    clearTimeout(this.stopTimer);
    this.goal = null;
  }

  /** Starts a fresh conversation. The OpenCode session is created lazily on first send. */
  async newSession(): Promise<void> {
    this.loadToken++;
    this.load = null;
    this.nextMode = null;
    this.leaveSession();
    this.clearSession();
    if (this.directory) await this.store.update(this.key("session"), undefined);
    this.sink.onStateChanged();
  }

  /**
   * Continues an existing OpenCode session: replays history, pending permissions, forms and
   * queue. `limit`: how many of its newest messages to load (the open session keeps its own,
   * so a reload after a rewind or a reconnect keeps the earlier messages the user loaded).
   */
  async openSession(id: string, limit?: number): Promise<boolean> {
    const token = ++this.loadToken;
    const selection = this.selectionVersion;
    const max = limit ?? (id === this.current?.id ? this.historyLimit : HISTORY_LIMIT);
    const load: NonNullable<typeof this.load> = { id, events: [], busy: null };
    this.load = load;
    try {
      const [summary, history, rootPermissions, rootForms, inbox, active, subagents] = await Promise.all([
        this.client.getSession(id),
        // Messages that cannot be read leave the session open, read-only, with a retry.
        this.client.listHistory(id, max).catch((e: unknown) => ({ failed: e })),
        this.client.listPermissions(id).catch(() => []),
        this.client.listForms(id).catch(() => []),
        this.client.listInbox(id).catch(() => []),
        this.client.activeSessions().catch(() => new Set<string>()),
        this.listSubagents(id),
      ]);
      // Only a running subagent can be waiting for an answer.
      const waiting = await Promise.all(
        subagents
          .map((s) => s.summary.id)
          .filter((s) => active.has(s))
          .map((s) =>
            Promise.all([
              this.client.listPermissions(s).catch(() => []),
              this.client.listForms(s).catch(() => []),
            ]),
          ),
      );
      const permissions = [...rootPermissions, ...waiting.flatMap(([p]) => p)];
      const forms = [...rootForms, ...waiting.flatMap(([, f]) => f)];
      if (token !== this.loadToken) return false;
      this.load = null;
      const reload = this.current?.id === id;
      const before = { items: this.transcript.items, task: this.task, cost: this.sessionCost };
      if (!reload) this.leaveSession();
      this.clearSession(reload);
      const failed = "failed" in history ? history.failed : null;
      const messages = "failed" in history ? [] : history.messages;
      this.historyLimit = max;
      this.historyMore = !("failed" in history) && history.more;
      if (failed) {
        this.historyError = friendlyError(failed, "Could not load the messages");
        this.log.error(`Loading the messages of ${id} failed`, failed);
      }
      this.subagents.restore(subagents, active);
      for (const s of subagents) this.watch.link(s.summary.id, s.parentID);
      for (const request of permissions)
        this.subagents.apply(request.sessionID, [{ type: "permission.requested", request, sensitive: [] }]);
      for (const form of forms) this.subagents.apply(form.sessionID, [{ type: "form.requested", form }]);
      this.current = summary;
      this.sessionCost = summary.cost;
      if (reload && before.cost !== null) this.sessionCost = Math.max(before.cost, summary.cost ?? 0);
      // A prompt accepted but not started yet is work too, though OpenCode lists no run.
      const sent = reload && (!!this.starting || inbox.some((i) => this.undelivered.has(i.id)));
      this.busy = load.busy ?? (active.has(id) || sent);
      this.replayHistory(id, messages);
      // Pending requests are restored silently: reopening never replays notifications.
      for (const request of permissions) {
        this.applyLocal(
          { type: "permission.requested", request, sensitive: describeSensitive(request.resources) },
          true,
        );
      }
      for (const form of forms) this.applyLocal({ type: "form.requested", form }, true);
      // Read apart from the messages, it can still list one that was delivered since.
      this.pending = inbox.filter((i) => !this.transcript.has(`user:${i.id}`));
      this.execActive = this.busy;
      try {
        this.task = deriveTaskFromHistory(messages, this.busy);
      } catch {
        this.task = null;
      }
      for (const item of inbox) this.pendingStartsTask.set(item.id, item.delivery === "queue");
      this.replayMissed(load, before.items);
      if (reload) this.keepRun(before, load.busy !== null, messages);
      if (this.busy) {
        if (!this.budget.active) this.budget.startTask(this.sessionCost, this.subagentCost());
        this.stuck.observe(id, [{ type: "session.busy" }], this.now());
      }
      for (const s of subagents)
        if (active.has(s.summary.id))
          this.stuck.observe(s.summary.id, [{ type: "session.busy" }], this.now());
      if (selection !== this.selectionVersion) {
        // A model, variant or agent chosen while the session loaded (a reload after the event
        // stream reconnected, say) is the user's latest choice: it goes to the session instead.
        void this.pushSelection(summary);
      } else {
        if (summary.modelKey && this.models?.some((m) => m.key === summary.modelKey)) {
          this.selectedModel = summary.modelKey;
          const model = this.models.find((m) => m.key === summary.modelKey);
          this.selectedVariant =
            summary.variant && model?.variants.includes(summary.variant) ? summary.variant : null;
        }
        if (summary.agent && this.agents?.some((a) => a.id === summary.agent))
          this.selectedAgent = summary.agent;
      }
      if (this.directory) await this.store.update(this.key("session"), id);
      this.watch.opened(id, this.watchContext());
      this.stripSessions.delete(id);
      void this.saveStrip();
      this.sink.onTranscriptReset(this.transcript.items);
      if (token !== this.loadToken) return false;
      // The task may have reached its limit while the event stream was down.
      if (reload && this.busy) {
        this.checkBudget(this.budget.recordSubagentCost(this.subagentCost()));
        if (this.sessionCost !== null) this.checkBudget(this.budget.recordCost(this.sessionCost));
      }
      this.flushDeferred();
      this.sink.onStateChanged();
      void this.refreshChanges();
      void this.loadGoal(id);
      return true;
    } catch (e) {
      // The user went on to another session: this one's failure is no news there.
      if (token !== this.loadToken) return false;
      this.load = null;
      this.log.error(`Opening session ${id} failed`, e);
      this.emit([{ type: "notice", level: "error", text: friendlyError(e, "Could not open the session") }]);
      return false;
    }
  }

  /**
   * Applies what arrived while a session loaded and its stored state may lack. Only events
   * that can be applied twice: text and thinking are taken once complete (whether the stored
   * part already has a streamed piece cannot be told), and step figures come from the history.
   */
  private replayMissed(load: NonNullable<typeof this.load>, old: readonly TranscriptItem[]): void {
    const now = Date.now();
    const lifecycle = load.events
      .filter((e) => e.sessionID === load.id)
      .flatMap((e) => e.events)
      .filter((ev) => ev.type === "session.busy" || ev.type === "session.idle")
      .at(-1);
    for (const env of load.events) {
      if (!env.sessionID) continue;
      if (env.parentID) this.subagents.created(env.sessionID, env.parentID, load.id, env.created);
      if (env.sessionID !== load.id) {
        if (!this.subagents.has(env.sessionID)) continue;
        this.subagents.apply(env.sessionID, env.events);
        for (const ev of env.events) if (isInputRequest(ev)) this.applyLocal(ev, true);
        continue;
      }
      for (const live of env.events) {
        const ev = stampTime(live, now);
        switch (ev.type) {
          case "tool.started":
          case "tool.input":
          case "tool.shell":
          case "tool.completed":
          case "tool.failed": {
            // A finished call would add its file changes to the turn a second time.
            const tool = this.transcript.get(`tool:${ev.toolId}`);
            const done = tool?.kind === "tool" && (tool.status === "completed" || tool.status === "failed");
            if (!done) this.applyLocal(ev, true);
            break;
          }
          case "inbox.delivered": {
            this.applyLocal(ev, true);
            // Its text was known only to the conversation as it was before the reload.
            const id = `user:${ev.id}`;
            const item = this.transcript.has(id) ? undefined : old.find((i) => i.id === id);
            if (item) this.transcript.upsert(item);
            break;
          }
          case "session.error":
            if (!this.lastTurn().some((i) => i.kind === "error")) this.applyLocal(ev, true);
            break;
          case "session.idle":
            if (live !== lifecycle) break;
            this.transcript.apply(ev);
            if (this.task && !this.busy) this.task = { ...this.task, status: taskStatus(ev.outcome) };
            break;
          case "usage.session":
            this.sessionCost = Math.max(this.sessionCost ?? 0, ev.cost);
            break;
          case "user.message":
          case "inbox.enqueued":
          case "inbox.cancelled":
          case "inbox.delivery":
          case "assistant.completed":
          case "reasoning.completed":
          case "subagent.report":
          case "background.notice":
          case "permission.requested":
          case "permission.sending":
          case "permission.resolved":
          case "form.requested":
          case "form.sending":
          case "form.resolved":
          case "session.renamed":
          case "session.permissions":
          case "goal.changed":
            this.applyLocal(ev, true);
            break;
          default:
            break;
        }
      }
    }
  }

  /** The conversation from its last user message on. */
  private lastTurn(items: readonly TranscriptItem[] = this.transcript.items): readonly TranscriptItem[] {
    let at = items.length - 1;
    while (at > 0 && items[at].kind !== "user") at--;
    return items.slice(Math.max(0, at));
  }

  /**
   * After the open session was read again: its task goes on, with the steps missed while
   * the event stream was down, and the cards OpenCode does not store come back.
   * `live`: its run started or ended during the load, so what Sidecar followed is newer.
   */
  private keepRun(
    before: { items: readonly TranscriptItem[]; task: TaskRecord | null },
    live: boolean,
    messages: readonly unknown[],
  ): void {
    const budgetStopped = before.task?.status === "budget-stopped" && this.task?.id === before.task.id;
    if (before.task && (live || (budgetStopped && !this.busy))) this.task = before.task;
    for (const id of this.undelivered)
      if (!this.pending.some((p) => p.id === id)) this.undelivered.delete(id);
    if (this.busy) {
      const stored = runSteps(messages);
      if (stored.steps > this.run.steps) {
        this.budget.addMissedSteps(stored.steps - this.run.steps);
        this.run = { ...this.run, ...stored };
      }
    } else {
      if (this.subagentsActive()) this.budget.waitForSubagents();
      else this.budget.endTask();
      this.stopping = false;
      this.ownRun = false;
      clearTimeout(this.stopTimer);
      this.closeDrain();
    }
    const old = this.lastTurn(before.items);
    if (old[0]?.kind !== "user" || old[0].id !== this.lastTurn()[0]?.id) return;
    for (const item of old) {
      if (item.kind === "budget") this.transcript.upsert(item);
      if (item.kind !== "error") continue;
      const stored = this.lastTurn().find((i) => i.kind === "error");
      this.transcript.upsert(stored ? { ...item, id: stored.id } : item);
    }
  }

  /**
   * Replays stored messages one by one: a message that cannot be read or replayed becomes a
   * placeholder row (its raw JSON kept for Open raw JSON), and the rest of the session shows.
   */
  private replayHistory(id: string, messages: readonly unknown[]): void {
    const bad: string[] = [];
    messages.forEach((m, i) => {
      const events = messageEvents(m, i);
      try {
        for (const ev of events) this.applyLocal(ev, true);
      } catch (e) {
        events.push({
          type: "history.unreadable",
          id: events.find((ev) => ev.type === "history.unreadable")?.id ?? messageId(m, i),
          reason: e instanceof Error ? e.message : String(e),
        });
        this.applyLocal(events[events.length - 1], true);
      }
      for (const ev of events)
        if (ev.type === "history.unreadable") {
          this.unreadable.set(ev.id, m);
          bad.push(`${ev.id} (${ev.reason})`);
        }
    });
    if (bad.length) this.log.warn(`${bad.length} message(s) of ${id} could not be shown: ${bad.join(", ")}`);
  }

  /** The open session's history for the view: earlier messages left out, loading, or failed. */
  historyView(): HistoryView {
    return {
      more: this.historyMore && this.historyLimit < MAX_HISTORY,
      capped: this.historyMore && this.historyLimit >= MAX_HISTORY,
      loading: this.historyLoading,
      error: this.historyError,
    };
  }

  /** Loads the open session's next HISTORY_LIMIT earlier messages (up to MAX_HISTORY in all). */
  async loadEarlier(): Promise<void> {
    const id = this.current?.id;
    if (!id || !this.historyMore || this.historyLoading || this.historyLimit >= MAX_HISTORY) return;
    this.historyLoading = true;
    this.sink.onStateChanged();
    try {
      await this.openSession(id, Math.min(MAX_HISTORY, this.historyLimit + HISTORY_LIMIT));
    } finally {
      this.historyLoading = false;
      this.sink.onStateChanged();
    }
  }

  /** Reads the open session's messages again after they failed to load. */
  async retryHistory(): Promise<void> {
    if (this.current) await this.openSession(this.current.id);
  }

  /**
   * A timeline entry as JSON, for Open raw JSON: an unreadable message as OpenCode sent it,
   * anything else as Sidecar holds it. Null when there is no such entry.
   */
  rawJson(itemId: string): { title: string; text: string } | null {
    const item = this.transcript.get(itemId) ?? this.viewer?.transcript.get(itemId);
    if (!item) return null;
    const raw = item.kind === "unreadable" ? this.unreadable.get(item.messageID) : item;
    const id = item.kind === "unreadable" ? item.messageID : item.id;
    let text: string;
    try {
      text = JSON.stringify(raw, null, 2) ?? String(raw);
    } catch (e) {
      text = `Could not turn it into JSON: ${e instanceof Error ? e.message : String(e)}`;
    }
    return { title: `${id.replace(/:/g, " ")}.json`, text };
  }

  /** Sends the selected model, variant and agent to the open session where they differ from `summary`. */
  private async pushSelection(summary: SessionSummary): Promise<void> {
    const variant = (v: string | null) => (v && v !== "default" ? v : null);
    if (summary.modelKey !== this.selectedModel || variant(summary.variant) !== this.selectedVariant)
      await this.pushModel("Model unavailable");
    if (this.selectedAgent && summary.agent !== this.selectedAgent && this.current) {
      const echo = SessionController.echoKey(this.current.id, { agent: this.selectedAgent });
      this.expectEcho(echo);
      try {
        await this.client.switchAgent(this.current.id, this.selectedAgent);
      } catch (e) {
        this.dropEcho(echo);
        this.log.error("Switching agent failed", e);
      }
    }
  }

  /** All subagent sessions below `root`, breadth-first (parents first), bounded by MAX_SUBAGENTS. */
  private async listSubagents(root: string): Promise<Array<{ summary: SessionSummary; parentID: string }>> {
    const found = new Map<string, { summary: SessionSummary; parentID: string }>();
    let level = [root];
    while (level.length > 0 && found.size < MAX_SUBAGENTS) {
      const children = await Promise.all(
        level.map(async (parentID) => ({
          parentID,
          list: await this.client.listChildSessions(parentID).catch(() => []),
        })),
      );
      level = [];
      for (const { parentID, list } of children) {
        for (const summary of list) {
          if (summary.id === root || found.has(summary.id) || found.size >= MAX_SUBAGENTS) continue;
          found.set(summary.id, { summary, parentID });
          level.push(summary.id);
        }
      }
    }
    return [...found.values()];
  }

  // ---------------------------------------------------------- session strip
  //
  // Sessions opened lately in the folder, and any that work or wait, as tabs above the
  // conversation. Sessions other than the open one are followed from the global event
  // stream (their history is never loaded); one that finishes, fails or starts waiting
  // is notified once. Side questions, subagents and other folders' sessions never are.

  private watchContext(): WatchContext {
    return {
      current: this.current?.id ?? null,
      known: (id) =>
        !this.asideIds.has(id) &&
        (id === this.current?.id || this.watch.has(id) || this.sessions.some((s) => s.id === id)),
      running: (id) => this.running.has(id),
    };
  }

  private async saveStrip(): Promise<void> {
    if (!this.directory) return;
    const saved = this.watch.saved();
    await this.store.update(this.key("strip"), saved.length ? saved : undefined);
  }

  /** The conversation being left: what it still waits on stays on its strip tab. */
  private leaveSession(): void {
    const id = this.current?.id;
    if (!id) return;
    this.watch.seedWaiting(
      id,
      this.transcript.items.flatMap((i) =>
        i.kind === "permission" && i.status === "pending"
          ? [{ id: i.request.id, sessionID: i.request.sessionID }]
          : i.kind === "form" && i.status === "pending"
            ? [{ id: i.form.id, sessionID: i.form.sessionID }]
            : [],
      ),
    );
  }

  private dropFromStrip(id: string): void {
    this.stripSessions.delete(id);
    if (this.watch.remove(id)) void this.saveStrip();
  }

  /** Takes a session off the strip; it stays in History. The open session stays. */
  closeStripTab(id: string): void {
    if (id === this.current?.id) return;
    this.dropFromStrip(id);
    this.sink.onStateChanged();
  }

  /** True for a session of the open folder (listed, or on the strip). */
  inFolder(id: string): boolean {
    return this.watchContext().known(id);
  }

  /** Requests waiting for an answer in sessions other than the open one. */
  backgroundWaitingCount(): number {
    return this.watch.backgroundWaiting(this.current?.id ?? null);
  }

  /** The strip's tabs, most recent first. */
  stripView(): StripTab[] {
    const ctx = this.watchContext();
    const listed = new Map(this.displaySessions().map((s) => [s.id, s]));
    const tabs: StripTab[] = [];
    for (const id of this.watch.ids()) {
      if (this.asideIds.has(id)) continue;
      const current = id === ctx.current;
      const summary = listed.get(id) ?? this.stripSessions.get(id);
      if (!current && !summary) {
        // Older than the listed sessions: shown once OpenCode has described it.
        this.loadStripSession(id);
        continue;
      }
      const title = current
        ? (this.currentTitle() ?? "Untitled session")
        : this.titledByUser(summary)
          ? summary!.title
          : displayTitle(summary!.title, this.titleCache.get(id));
      let status: StripStatus;
      if (current)
        status =
          this.pendingRequestCount() > 0
            ? "waiting"
            : this.busy || this.subagentsActive()
              ? "running"
              : "idle";
      else status = this.watch.status(id, ctx);
      tabs.push({ id, title, status, current });
    }
    return tabs;
  }

  private loadStripSession(id: string): void {
    if (this.stripSessions.has(id)) return;
    this.stripSessions.set(id, null);
    const dir = this.directory;
    this.client
      .getSession(id)
      .then((s) => {
        if (dir !== this.directory) return;
        if (s.archived) this.dropFromStrip(id);
        else this.stripSessions.set(id, s);
        this.sink.onStateChanged();
      })
      .catch((e: unknown) => {
        if (dir !== this.directory) return;
        if (e instanceof OpenCodeHttpError && e.status === 404) {
          this.dropFromStrip(id);
          this.sink.onStateChanged();
        } else
          this.log.warn(`Loading strip session ${id} failed: ${e instanceof Error ? e.message : String(e)}`);
      });
  }

  /** A session's title for a notice. */
  private titleOf(id: string): string {
    if (id === this.current?.id) return this.currentTitle() ?? "Untitled session";
    const s = this.sessions.find((x) => x.id === id) ?? this.stripSessions.get(id);
    if (s && this.titledByUser(s)) return s.title;
    return displayTitle(s?.title, this.titleCache.get(id));
  }

  /** Live events of any session, for the strip and the background notices. */
  private watchEvents(raw: unknown, env: NormalizedEnvelope): void {
    const id = env.sessionID!;
    if (env.parentID && env.created) this.watch.link(id, env.parentID);
    if (isRemovalEvent(raw)) {
      if (this.watch.has(id) && id !== this.current?.id) {
        this.dropFromStrip(id);
        this.sink.onStateChanged();
      }
      return;
    }
    if (!env.events.length) return;
    const ctx = this.watchContext();
    const root = this.watch.rootOf(id);
    // A later run is read again if Sidecar reconnects during it.
    if (id === root && env.events.some((ev) => ev.type === "session.idle")) this.scanned.delete(root);
    const { changed, save, notices } = this.watch.apply(id, env.events, ctx);
    if (save) void this.saveStrip();
    if (changed && root !== ctx.current) this.sink.onStateChanged();
    for (const n of notices) this.noticeBackground(n);
  }

  private noticeBackground(n: BackgroundNotice): void {
    const title = this.titleOf(n.sessionID);
    this.log.info(`Background session ${n.sessionID}: ${n.kind}`);
    this.sink.onTaskNotice?.({
      kind: n.kind,
      key: n.key,
      summary: title,
      sessionTitle: title,
      sessionID: n.sessionID,
      ...(n.detail ? { detail: n.detail } : {}),
    });
  }

  /**
   * Reads what the folder's working background sessions wait on (OpenCode's pending
   * lists, theirs and their running subagents'), once per run, so a request raised before
   * Sidecar connected shows on the strip too. Never notifies.
   */
  private async scanBackground(): Promise<void> {
    const dir = this.directory;
    const roots = this.sessions
      .filter((s) => this.running.has(s.id) && s.id !== this.current?.id && !this.scanned.has(s.id))
      .slice(0, STRIP_MAX)
      .map((s) => s.id);
    for (const root of roots) {
      this.scanned.add(root);
      try {
        const subagents = await this.listSubagents(root);
        for (const s of subagents) this.watch.link(s.summary.id, s.parentID);
        const ids = [root, ...subagents.map((s) => s.summary.id).filter((s) => this.running.has(s))];
        const lists = await Promise.all(
          ids.map((s) => Promise.all([this.client.listPermissions(s), this.client.listForms(s)])),
        );
        if (dir !== this.directory || this.disposed || root === this.current?.id) continue;
        this.watch.seedWaiting(
          root,
          lists.flatMap(([permissions, forms]) => [
            ...permissions.map((p) => ({ id: p.id, sessionID: p.sessionID })),
            ...forms.map((f) => ({ id: f.id, sessionID: f.sessionID })),
          ]),
        );
        if (this.watch.show(root, this.watchContext())) void this.saveStrip();
        this.sink.onStateChanged();
      } catch (e) {
        this.log.warn(`Checking session ${root} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // -------------------------------------------------------------- subagents

  /** Progress of the open session's subagents, parents before their own subagents. */
  subagentViews(): SubagentView[] {
    return this.subagents.views();
  }

  /** The subagent conversation the user opened, if any. */
  viewingSubagent(): { id: string; loading: boolean } | null {
    return this.viewer ? { id: this.viewer.id, loading: this.viewer.loading } : null;
  }

  subagentItems(): TranscriptItem[] {
    return this.viewer?.transcript.items ?? [];
  }

  /** Opens a subagent's conversation: its history, then its live events. */
  async openSubagent(id: string): Promise<boolean> {
    if (!this.current || !this.subagents.has(id)) return false;
    const token = ++this.viewerToken;
    this.viewer = { id, transcript: new Transcript(), loading: true };
    this.sink.onSubagentTranscript?.(id, []);
    this.sink.onStateChanged();
    try {
      const messages = await this.client.listMessages(id, HISTORY_LIMIT);
      if (token !== this.viewerToken || !this.viewer) return false;
      const t = this.viewer.transcript;
      t.reset();
      for (const ev of historyToEvents(messages)) t.apply(ev);
      // Requests the subagent is waiting on are already in the conversation; show them here too.
      for (const item of this.transcript.items) {
        if (item.kind === "permission" && item.request.sessionID === id) t.upsert(item);
        else if (item.kind === "form" && item.form.sessionID === id) t.upsert(item);
      }
      this.viewer.loading = false;
      this.sink.onSubagentTranscript?.(id, t.items);
      this.sink.onStateChanged();
      return true;
    } catch (e) {
      if (token !== this.viewerToken) return false;
      this.log.error(`Opening subagent ${id} failed`, e);
      this.closeSubagent();
      this.emit([{ type: "notice", level: "error", text: friendlyError(e, "Could not open the subagent") }]);
      return false;
    }
  }

  closeSubagent(): void {
    if (!this.viewer) return;
    this.viewerToken++;
    this.viewer = null;
    this.sink.onStateChanged();
  }

  /** Stops one subagent (OpenCode interrupt on its session); the rest of the task continues. */
  async stopSubagent(id: string): Promise<void> {
    if (!this.subagents.has(id)) return;
    try {
      await this.client.interrupt(id);
      this.log.info(`Subagent ${id} interrupted`);
    } catch (e) {
      this.log.error(`Stopping subagent ${id} failed`, e);
      this.emit([{ type: "notice", level: "error", text: friendlyError(e, "Could not stop the subagent") }]);
    }
  }

  /** True while a subagent of the open session is still working. */
  private subagentsActive(): boolean {
    return this.subagents.views().some((v) => v.status === "running" || v.status === "waiting");
  }

  private modelRef(): { providerID: string; id: string; variant?: string } | undefined {
    const model = this.models?.find((m) => m.key === this.selectedModel);
    if (!model) return undefined;
    return {
      providerID: model.providerID,
      id: model.id,
      ...(this.selectedVariant ? { variant: this.selectedVariant } : {}),
    };
  }

  async selectModel(key: string): Promise<void> {
    const model = this.models?.find((m) => m.key === key);
    if (!model) return;
    this.selectionVersion++;
    this.selectedModel = key;
    // Restore this model's last valid variant for the workspace.
    this.selectedVariant = this.rememberedVariant(key);
    // Sent (and its echo expected) before anything is awaited: an echo of an earlier switch
    // arriving meanwhile must not count as the latest choice and undo this one.
    const pushed = this.pushModel("Model unavailable");
    if (this.directory) await this.store.update(this.key("model"), key);
    this.sink.onStateChanged();
    await pushed;
  }

  /** Selects a model variant (null = model default). Only variants OpenCode lists are accepted. */
  async selectVariant(variant: string | null): Promise<void> {
    const model = this.models?.find((m) => m.key === this.selectedModel);
    if (!model) return;
    if (variant !== null && !model.variants.includes(variant)) return;
    this.selectionVersion++;
    this.selectedVariant = variant;
    const pushed = this.pushModel("Could not switch the model variant");
    if (this.directory) await this.store.update(this.variantKey(model.key), variant ?? undefined);
    this.sink.onStateChanged();
    await pushed;
  }

  /**
   * Selections Sidecar sent that OpenCode has not echoed back yet (`session.model.selected`,
   * `session.agent.selected`). An echo can arrive after a newer local choice; it must not undo it.
   */
  private selectionEchoes: string[] = [];
  /** The last selection Sidecar sent, per session and kind (model or agent). */
  private latestSelection = new Map<string, string>();

  private static echoKey(
    sessionID: string,
    sel: { agent?: string; modelKey?: string; variant?: string | null },
  ): string {
    // OpenCode records "no variant" as `default`.
    if (sel.agent) return `${sessionID} agent ${sel.agent}`;
    const variant = sel.variant && sel.variant !== "default" ? sel.variant : "";
    return `${sessionID} model ${sel.modelKey ?? ""}#${variant}`;
  }

  private static echoKind(key: string): string {
    return key.slice(0, key.indexOf(" ", key.indexOf(" ") + 1));
  }

  private expectEcho(key: string): void {
    this.selectionEchoes.push(key);
    this.latestSelection.set(SessionController.echoKind(key), key);
    // Echoes lost with a dropped event stream must not pile up.
    if (this.selectionEchoes.length > 20) this.selectionEchoes.shift();
  }

  /** Forgets a selection OpenCode refused (it will not be echoed). */
  private dropEcho(key: string): void {
    const at = this.selectionEchoes.lastIndexOf(key);
    if (at >= 0) this.selectionEchoes.splice(at, 1);
  }

  /**
   * Whether a selection event only echoes a change Sidecar made before its latest one.
   * Echoes can arrive in any order, so the latest choice is kept apart from the list.
   */
  private staleEcho(sessionID: string, sel: { agent?: string; modelKey?: string; variant?: string | null }) {
    const key = SessionController.echoKey(sessionID, sel);
    const at = this.selectionEchoes.indexOf(key);
    if (at < 0) return false;
    this.selectionEchoes.splice(at, 1);
    return this.latestSelection.get(SessionController.echoKind(key)) !== key;
  }

  private async pushModel(failure: string): Promise<void> {
    const ref = this.modelRef();
    if (!this.current || !ref) return;
    const echo = SessionController.echoKey(this.current.id, {
      modelKey: `${ref.providerID}/${ref.id}`,
      variant: ref.variant,
    });
    // Recorded before the request: OpenCode can publish the event before it answers.
    this.expectEcho(echo);
    try {
      await this.client.switchModel(this.current.id, ref);
    } catch (e) {
      this.dropEcho(echo);
      this.log.error("Switching model failed", e);
      this.emit([{ type: "notice", level: "error", text: friendlyError(e, failure) }]);
    }
  }

  async selectAgent(id: string): Promise<void> {
    if (!this.agents?.some((a) => a.id === id)) return;
    this.selectionVersion++;
    this.selectedAgent = id;
    // Expected before anything is awaited (see selectModel).
    const session = this.current;
    const echo = session ? SessionController.echoKey(session.id, { agent: id }) : null;
    if (echo) this.expectEcho(echo);
    if (this.directory) await this.store.update(this.key("agent"), id);
    this.sink.onStateChanged();
    if (session && echo) {
      try {
        await this.client.switchAgent(session.id, id);
      } catch (e) {
        this.dropEcho(echo);
        this.log.error("Switching agent failed", e);
        this.emit([{ type: "notice", level: "error", text: friendlyError(e, "Could not switch agent") }]);
        return;
      }
      await this.refitMode();
    }
  }

  async selectBudget(level: BudgetLevel): Promise<void> {
    this.budget.setLevel(level);
    if (this.directory) await this.store.update(this.key("budget"), level);
    this.sink.onStateChanged();
    this.checkBudget(this.budget.evaluate());
    this.flushDeferred();
  }

  private flushDeferred(): void {
    const d = this.deferred.splice(0);
    if (d.length) this.emit(d);
  }

  // ---------------------------------------------------------------- prompts

  /**
   * Sends a prompt. While the agent is running, `delivery` decides how OpenCode
   * handles it: "steer" (injected at the next step) or "queue" (after the task).
   * Returns false when nothing was sent (caller may restore the input).
   */
  async send(
    text: string,
    attachments: readonly ContextAttachment[],
    delivery?: InboxDelivery,
    mentions: readonly ResolvedMention[] = [],
    pastes: readonly PastedText[] = [],
  ): Promise<boolean> {
    if (!this.directory) {
      this.emit([{ type: "notice", level: "error", text: "Open a folder to start an OpenCode session." }]);
      return false;
    }
    if (this.busy && (!delivery || !this.current)) return false;
    if (this.historyError && this.current) {
      // Read-only: a prompt now would go in after messages nobody could see.
      this.emit([
        { type: "notice", level: "info", text: "Load the session's messages again before sending." },
      ]);
      return false;
    }
    const payload = buildPrompt(text, attachments, mentions, pastes);
    if (!payload.text) {
      if (payload.files.length) {
        this.emit([
          { type: "notice", level: "info", text: "Type a message to send with the attached files." },
        ]);
      }
      return false;
    }
    return this.dispatch(payload, this.busy ? delivery : undefined);
  }

  /** The open session, created on first use (like the first prompt does). */
  private async ensureSession(): Promise<SessionSummary> {
    if (this.current) return this.current;
    const view = this.viewSeq;
    const dir = this.directory;
    // Drops a session still loading; one the user opens from here on wins over the new one.
    this.loadToken++;
    this.load = null;
    // The approval mode picked for it, or the folder's, is set as the session is created.
    const mode = this.nextMode ?? this.folderMode();
    const permissions =
      mode && mode !== "default" ? presetRules(mode, this.rulesOf(this.selectedAgent)) : undefined;
    const created = await this.client.createSession({
      directory: this.directory!,
      agent: this.selectedAgent ?? undefined,
      model: this.modelRef(),
      ...(permissions?.length ? { permissions } : {}),
    });
    if (mode && mode !== "default") this.modeHints.set(created.id, mode);
    this.log.info(`Created session ${created.id}`);
    this.scheduleSessionsRefresh();
    if (view !== this.viewSeq) {
      // The user opened another session or folder meanwhile: this one works in the background.
      if (dir === this.directory) {
        this.stripSessions.set(created.id, created);
        if (this.watch.show(created.id, this.watchContext())) void this.saveStrip();
      }
      return created;
    }
    this.nextMode = null;
    this.current = created;
    this.sessionCost = created.cost ?? 0;
    await this.store.update(this.key("session"), created.id);
    this.watch.opened(created.id, this.watchContext());
    this.stripSessions.set(created.id, created);
    void this.saveStrip();
    return created;
  }

  /** Runs an OpenCode slash command; its arguments go as the command's text. */
  async runCommand(name: string, text: string, delivery?: InboxDelivery): Promise<boolean> {
    if (!this.directory) return false;
    if (!this.commands.some((c) => c.name === name)) {
      this.emit([{ type: "notice", level: "error", text: `Unknown command /${name}.` }]);
      return false;
    }
    const view = this.viewSeq;
    const wasBusy = this.busy;
    try {
      const s = await this.ensureSession();
      await this.client.runCommand(s.id, name, text, wasBusy ? delivery : undefined);
      this.log.info(`Command /${name} sent to ${s.id}`);
      if (!wasBusy && view === this.viewSeq) {
        // A goal goes on (and stops) by itself, and pausing one starts no run.
        this.ownRun = name !== "goal";
        this.lastStart = name === "goal" ? null : { command: name, text };
      }
      return true;
    } catch (e) {
      this.log.error(`Command /${name} failed`, e);
      this.emit([{ type: "notice", level: "error", text: friendlyError(e, `Could not run /${name}`) }]);
      return false;
    }
  }

  /** Asks OpenCode to summarize the conversation so far (it runs at the next step boundary). */
  async compact(): Promise<void> {
    if (!this.current) {
      this.emit([{ type: "notice", level: "info", text: "Nothing to compact yet." }]);
      return;
    }
    try {
      await this.client.compact(this.current.id);
      this.log.info(`Compaction requested for ${this.current.id}`);
    } catch (e) {
      this.log.error("Compaction request failed", e);
      this.emit([
        { type: "notice", level: "error", text: friendlyError(e, "Could not compact the conversation") },
      ]);
    }
  }

  /**
   * Runs `!command` in the session's working directory; output shows as a shell row.
   * Resolves once it is done, or to false when it did not run (the caller restores the line).
   */
  async runShell(command: string): Promise<boolean> {
    if (!this.directory || !command.trim()) return false;
    if (this.busy) {
      this.emit([
        {
          type: "notice",
          level: "info",
          text: "Wait for the agent to finish before running a shell command.",
        },
      ]);
      return false;
    }
    const rows = () => this.transcript.items.filter((i) => i.id.startsWith("tool:shell-live:")).length;
    const before = rows();
    let sentTo: string | null = null;
    try {
      const s = await this.ensureSession();
      sentTo = s.id;
      await this.client.runShell(s.id, command.trim());
      this.log.info(`Shell command run in ${s.id} (${command.length} chars)`);
      return true;
    } catch (e) {
      // The request was cut off after the command had started: its row says how it goes on.
      // In another session by now, the user cannot use the line there.
      const left = sentTo !== null && this.current?.id !== sentTo;
      if (!(e instanceof OpenCodeHttpError) && (left || rows() > before)) {
        this.log.warn(`Lost the wait for a shell command: ${e instanceof Error ? e.message : String(e)}`);
        return true;
      }
      this.log.error("Shell command failed", e);
      this.emit([
        { type: "notice", level: "error", text: friendlyError(e, "Could not run the shell command") },
      ]);
      return false;
    }
  }

  private async dispatch(payload: PromptPayload, delivery?: InboxDelivery): Promise<boolean> {
    const wasBusy = this.busy;
    const view = this.viewSeq;
    const starting = {};
    if (!wasBusy) {
      this.busy = true;
      this.starting = starting;
      this.noteLoad(true);
      // A new task: one that still waits on its subagents is not counted into it.
      if (payload.text !== CONTINUE_TEXT) this.budget.endTask();
      this.sink.onStateChanged();
    }
    try {
      const session = await this.ensureSession();
      const res = await this.client.prompt(session.id, {
        ...payload,
        ...(delivery ? { delivery } : {}),
      });
      if (view !== this.viewSeq) {
        // Another session is open now: the prompt went to its own one, which shows it.
        this.log.info(`Prompt sent to ${session.id}, no longer open`);
        return true;
      }
      const delivered = this.deliveredEarly.has(res.id) || this.transcript.has(`user:${res.id}`);
      if (!wasBusy) this.ownRun = true;
      if (!wasBusy || (delivered && delivery === "queue")) this.lastStart = { payload };
      else if (!delivered) this.waitingPayloads.set(res.id, payload);
      if (!wasBusy && res.id && !this.deliveredEarly.has(res.id) && !this.transcript.has(`user:${res.id}`))
        this.undelivered.add(res.id);
      this.log.info(
        `Prompt sent to ${session.id} (${payload.text.length} chars, ${payload.files.length} file attachment(s)${delivery ? `, ${delivery}` : ""})`,
      );
      // The server echoes the message as session.inbox.enqueued/delivered; this covers missed events.
      if (res.id && !this.transcript.has(`user:${res.id}`) && !this.pending.some((p) => p.id === res.id)) {
        const [ev] = historyToEvents([
          { type: "user", id: res.id, text: payload.text, files: payload.files },
        ]);
        if (ev?.type === "user.message") {
          if (this.deliveredEarly.has(res.id) || !wasBusy) {
            this.deliveredEarly.delete(res.id);
            this.trackUserMessage(res.id, payload.text, !wasBusy || delivery === "queue");
            this.emit([{ ...ev, raw: payload.text }]);
          } else
            this.emit([
              {
                type: "inbox.enqueued",
                id: ev.id,
                text: ev.text,
                attachments: ev.attachments,
                delivery: delivery ?? "steer",
              },
            ]);
        }
      }
      return true;
    } catch (e) {
      this.log.error("Sending prompt failed", e);
      const here = view === this.viewSeq;
      if (!wasBusy && here) {
        this.busy = false;
        this.stopping = false;
        this.noteLoad(false);
      }
      const what = here ? "Session failed" : "Your message to the session you left was not sent";
      this.emit([{ type: "notice", level: "error", text: friendlyError(e, what) }]);
      this.sink.onStateChanged();
      return false;
    } finally {
      if (this.starting === starting) this.starting = null;
    }
  }

  /** The open session's run started or ended while the session is read again. */
  private noteLoad(busy: boolean): void {
    if (this.load && this.load.id === this.current?.id) this.load.busy = busy;
  }

  /** Sends what started the failed run again (explicit user action): its prompt or command. */
  async retry(): Promise<boolean> {
    const start = this.lastStart;
    if (this.busy || !start || !this.directory) return false;
    if ("payload" in start) return this.dispatch(start.payload);
    return this.runCommand(start.command, start.text);
  }

  /** Switches a waiting message between steer (next step) and queue (after the task). */
  async setPendingDelivery(id: string, delivery: InboxDelivery): Promise<void> {
    const item = this.pending.find((p) => p.id === id);
    if (!this.current || !item || item.delivery === delivery) return;
    try {
      await this.client.setInboxDelivery(this.current.id, id, delivery);
      this.applyInbox({ type: "inbox.delivery", id, delivery });
      this.sink.onStateChanged();
    } catch (e) {
      this.log.warn(`Changing a waiting message failed: ${e instanceof Error ? e.message : String(e)}`);
      this.emit([
        { type: "notice", level: "info", text: "That message was already delivered to the agent." },
      ]);
    }
  }

  /** Removes a pending steering/queued message before OpenCode delivers it. Returns its text. */
  async cancelPending(id: string): Promise<string | null> {
    const item = this.pending.find((p) => p.id === id);
    if (!this.current || !item) return null;
    try {
      await this.client.cancelInbox(this.current.id, id);
      this.applyInbox({ type: "inbox.cancelled", id });
      this.sink.onStateChanged();
      return item.text;
    } catch (e) {
      this.log.warn(`Cancelling queued message failed: ${e instanceof Error ? e.message : String(e)}`);
      this.emit([
        { type: "notice", level: "info", text: "That message was already delivered to the agent." },
      ]);
      return null;
    }
  }

  /** Cancels the active execution through OpenCode's interrupt API. */
  async stop(): Promise<void> {
    if (!this.busy) return;
    const view = this.viewSeq;
    this.stopping = true;
    this.sink.onStateChanged();
    // Before OpenCode has the prompt there is nothing to interrupt, and it would run anyway.
    while (this.starting && view === this.viewSeq && !this.disposed) await delay(20);
    if (view !== this.viewSeq || !this.current || !this.busy) return;
    const id = this.current.id;
    try {
      const deadline = Date.now() + (this.timing.deliveryWaitMs ?? 3000);
      while (this.undelivered.size && this.current?.id === id && Date.now() < deadline) await delay(50);
      if (view !== this.viewSeq || !this.busy) return;
      const interrupted = await this.client.interrupt(id);
      this.log.info(`Interrupt ${id}: ${interrupted ? "accepted" : "nothing running"}`);
      if (!interrupted) {
        this.busy = false;
        this.stopping = false;
        this.budget.endTask();
        this.sink.onStateChanged();
        return;
      }
      clearTimeout(this.stopTimer);
      this.stopTimer = setTimeout(() => void this.verifyStopped(id), this.timing.stopCheckMs);
    } catch (e) {
      this.stopping = false;
      this.log.error("Interrupt failed", e);
      this.emit([{ type: "notice", level: "error", text: friendlyError(e, "Could not stop the session") }]);
      this.sink.onStateChanged();
    }
  }

  private async verifyStopped(id: string): Promise<void> {
    if (this.current?.id !== id || !this.stopping) return;
    try {
      const active = await this.client.activeSessions();
      if (!active.has(id)) {
        this.busy = false;
        this.stopping = false;
        this.budget.endTask();
        this.sink.onStateChanged();
      }
    } catch {
      // keep current state; the event stream will settle it
    }
  }

  /** Renames the open session; the title shows in the header and the history list. */
  async renameSession(title: string): Promise<void> {
    const t = title.trim().slice(0, 200);
    if (!this.current || !t) return;
    const id = this.current.id;
    try {
      await this.client.renameSession(id, t);
      const titles = Object.entries(this.store.get<Record<string, string>>(TITLES_KEY) ?? {});
      const kept = titles.filter(([k]) => k !== id).slice(1 - MAX_TITLES);
      await this.store.update(TITLES_KEY, Object.fromEntries([...kept, [id, t]]));
      if (this.current?.id === id) this.current = { ...this.current, title: t };
      this.sink.onStateChanged();
      void this.refreshSessions();
    } catch (e) {
      this.log.error("Rename failed", e);
      this.emit([{ type: "notice", level: "error", text: friendlyError(e, "Could not rename the session") }]);
    }
  }

  /**
   * Forks the open session into a new one and opens it: the conversation before one of
   * its prompts (`messageID`), or all of it. The original session is left as it was.
   * Returns the prompt's text, so it can go into the message box, or "" for a full fork;
   * null when nothing was forked.
   */
  async fork(messageID?: string): Promise<string | null> {
    const item = messageID ? this.transcript.get(`user:${messageID}`) : undefined;
    if (!this.current || (messageID && item?.kind !== "user")) return null;
    const from = this.current.id;
    let forked: SessionSummary;
    try {
      forked = await this.client.forkSession(from, messageID);
      this.log.info(`Forked ${from}${messageID ? ` before ${messageID}` : ""} into ${forked.id}`);
    } catch (e) {
      this.log.error("Fork failed", e);
      this.emit([{ type: "notice", level: "error", text: friendlyError(e, "Could not fork the session") }]);
      return null;
    }
    await this.refreshSessions();
    if (!this.sessions.some((s) => s.id === forked.id)) this.sessions = [forked, ...this.sessions];
    if (!(await this.openSession(forked.id))) return null;
    return item?.kind === "user" ? item.text : "";
  }

  // ------------------------------------------------------------ side questions
  //
  // `/btw <question>` asks in a copy of the open session (OpenCode's fork), so the
  // answer can use the conversation while the main session's context, run, queue and
  // requests stay as they are. The copy runs the Plan agent when OpenCode lists it (it
  // cannot edit files), and is deleted when the aside closes.

  /** The side question for the view, or null. */
  asideView(): AsideView | null {
    const a = this.aside;
    if (!a) return null;
    return {
      status: a.status,
      turns: a.turns.map((t) => ({ ...t })),
      error: a.error,
      activity: a.activity,
    };
  }

  private asideChanged(): void {
    this.sink.onAsideChanged?.(this.asideView());
  }

  /** Remembers a side-question session until it is deleted (cleaned up at the next start). */
  private async trackAside(id: string, keep: boolean): Promise<void> {
    if (keep) this.asideIds.add(id);
    else this.asideIds.delete(id);
    const saved = new Set(this.store.get<string[]>(ASIDES_KEY) ?? []);
    if (keep) saved.add(id);
    else saved.delete(id);
    await this.store.update(ASIDES_KEY, saved.size ? [...saved] : undefined);
  }

  /**
   * Asks a side question: the first one makes the side thread, later ones follow up in
   * it. Does nothing while the side thread is still answering.
   */
  async askAside(question: string): Promise<void> {
    const q = question.trim();
    if (!q || !this.directory) return;
    let a = this.aside;
    if (a && a.status !== "idle") return;
    if (!a || !a.id) {
      a = {
        id: null,
        main: this.current?.id ?? null,
        token: ++this.asideToken,
        status: "starting",
        turns: [],
        error: null,
        activity: null,
        parts: new Map(),
      };
      this.aside = a;
    }
    a.turns.push({ question: q, answer: "", error: null, done: false });
    a.parts = new Map();
    a.status = a.id ? "running" : "starting";
    a.error = null;
    a.activity = null;
    this.asideChanged();
    const turn = a.turns[a.turns.length - 1];
    const token = a.token;
    try {
      if (!a.id) {
        const id = await this.openAsideSession();
        if (this.aside?.token !== token) {
          // Closed while the copy was being made.
          await this.dropAsideSession(id, false);
          return;
        }
        a.id = id;
        a.status = "running";
      }
      await this.client.prompt(a.id, { text: ASIDE_PREFIX + q, files: [] });
      this.log.info(`Side question sent to ${a.id} (${q.length} chars)`);
    } catch (e) {
      if (this.aside?.token !== token) return;
      this.log.error("Side question failed", e);
      const msg = friendlyError(
        e,
        a.id ? "Could not ask the side question" : "Could not start the side thread",
      );
      if (a.id) turn.error = msg;
      else a.error = msg;
      turn.done = true;
      a.status = "idle";
    }
    this.asideChanged();
  }

  /**
   * A copy of the open session for a side question, with the main session's model and
   * the Plan agent. With nothing to copy yet (OpenCode cannot fork an empty session),
   * a new session in the folder.
   */
  private async openAsideSession(): Promise<string> {
    const agent = this.agents?.some((x) => x.id === "plan") ? "plan" : (this.selectedAgent ?? undefined);
    const model = this.modelRef();
    const from = this.current;
    const fresh = async () => {
      const s = await this.client.createSession({ directory: this.directory!, agent, model });
      await this.trackAside(s.id, true);
      this.log.info(`Side thread ${s.id} started in a new session`);
      return s.id;
    };
    if (!from || !this.transcript.items.length) return fresh();
    let s: SessionSummary;
    try {
      s = await this.client.forkSession(from.id);
    } catch (e) {
      // "Cannot fork empty session": a session with no messages yet.
      if (e instanceof OpenCodeHttpError && e.status === 400 && /empty/i.test(e.message)) return fresh();
      throw e;
    }
    await this.trackAside(s.id, true);
    this.log.info(`Side thread ${s.id} forked from ${from.id}`);
    // The copy keeps the session's own model and agent; the ones picked now win.
    const variant = (v: string | null) => (v && v !== "default" ? v : null);
    if (model && (s.modelKey !== this.selectedModel || variant(s.variant) !== this.selectedVariant))
      await this.client.switchModel(s.id, model);
    if (agent && s.agent !== agent) await this.client.switchAgent(s.id, agent);
    return s.id;
  }

  /** Stops (when running) and deletes a side-question session; kept for later cleanup if that fails. */
  private async dropAsideSession(id: string, running: boolean): Promise<void> {
    if (running) await this.client.interrupt(id).catch(() => false);
    try {
      await this.client.deleteSession(id);
      await this.trackAside(id, false);
      this.log.info(`Deleted side thread ${id}`);
    } catch (e) {
      // A session that is already gone is as good as deleted.
      if (e instanceof OpenCodeHttpError && e.status === 404) await this.trackAside(id, false);
      else this.log.warn(`Deleting side thread ${id} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Closes the side question and deletes its session: it was only ever a scratch copy,
   * and archiving would keep a full copy of the conversation in the Archived list.
   */
  async closeAside(): Promise<void> {
    const a = this.aside;
    if (!a) return;
    this.aside = null;
    this.asideChanged();
    if (a.id) await this.dropAsideSession(a.id, a.status !== "idle");
  }

  /**
   * Sends the latest side answer to the session it was asked from, as a short note: queued
   * while the agent works, so its task is not steered off course. That session may no
   * longer be the open one. Returns false when nothing was sent.
   */
  async asideToMain(): Promise<boolean> {
    const a = this.aside;
    const turn = [...(a?.turns ?? [])].reverse().find((t) => t.done && t.answer.trim());
    if (!a || !turn) return false;
    const answer =
      turn.answer.length > ASIDE_MAX_ANSWER ? `${turn.answer.slice(0, ASIDE_MAX_ANSWER)}…` : turn.answer;
    const text = `For context, I asked a side question.\n\nQuestion: ${turn.question}\n\nAnswer:\n${answer.trim()}`;
    let sent: boolean;
    if (!a.main || a.main === this.current?.id)
      sent = await this.send(text, [], this.busy ? "queue" : undefined);
    else {
      const main = a.main;
      try {
        await this.client.prompt(main, {
          text,
          files: [],
          ...(this.running.has(main) ? { delivery: "queue" as const } : {}),
        });
        this.log.info(`Side answer sent to ${main} (${text.length} chars)`);
        sent = true;
      } catch (e) {
        this.log.error("Sending the side answer failed", e);
        a.error =
          e instanceof OpenCodeHttpError && e.status === 404
            ? "The session this side question was asked from was deleted."
            : friendlyError(e, "Could not send the answer");
        sent = false;
      }
    }
    if (sent) {
      turn.sent = true;
      a.error = null;
    }
    this.asideChanged();
    return sent;
  }

  /** Deletes side-question sessions left by an earlier run (VS Code closed with one open). */
  async cleanupAsides(): Promise<void> {
    const open = this.aside?.id;
    for (const id of this.store.get<string[]>(ASIDES_KEY) ?? [])
      if (id !== open) await this.dropAsideSession(id, true);
  }

  /** Events of the side question's session (and its subagents) go to the aside card only. */
  private applyAside(sessionID: string, events: readonly UiEvent[]): void {
    const a = this.aside;
    const turn = a?.turns[a.turns.length - 1];
    let changed = false;
    for (const ev of events) {
      // Nothing may wait on an answer nobody sees: the side thread gets no tools that ask.
      if (ev.type === "permission.requested") {
        void this.client
          .replyPermission(ev.request.sessionID, ev.request.id, "reject", ASIDE_REJECT)
          .catch(() => undefined);
        continue;
      }
      if (ev.type === "form.requested") {
        void this.client.cancelForm(ev.form.sessionID, ev.form.id).catch(() => undefined);
        continue;
      }
      if (!a || !turn || sessionID !== a.id) continue;
      switch (ev.type) {
        case "assistant.delta":
          a.parts.set(ev.partId, (a.parts.get(ev.partId) ?? "") + ev.delta);
          break;
        case "assistant.completed":
          a.parts.set(ev.partId, ev.text);
          break;
        case "tool.started":
          a.activity = `Using ${ev.name}…`;
          changed = true;
          continue;
        case "session.busy":
          a.status = "running";
          changed = true;
          continue;
        case "session.error": {
          const model = this.models?.find((m) => m.key === ev.modelKey);
          const raw = ev.error ?? { type: "unknown", message: ev.message, status: null, body: null };
          const f = classifyError(raw, {
            modelName: model?.name ?? null,
            providerName: model?.providerName ?? null,
          });
          turn.error = f.detail && f.detail !== f.title ? `${f.title} ${f.detail}` : f.title;
          changed = true;
          continue;
        }
        case "session.idle":
          a.status = "idle";
          a.activity = null;
          turn.done = true;
          if (ev.outcome === "failed" && !turn.error && !turn.answer)
            turn.error = "The side question failed.";
          changed = true;
          continue;
        default:
          continue;
      }
      turn.answer = [...a.parts.values()].filter((t) => t.trim()).join("\n\n");
      a.activity = null;
      changed = true;
    }
    if (changed) this.asideChanged();
  }

  /** Files and folders of the open folder matching `query`, ranked by OpenCode. */
  async findFiles(query: string, limit: number): Promise<FoundFile[]> {
    if (!this.directory || !query) return [];
    return this.client.findFiles(this.directory, query, limit).catch((e: unknown) => {
      this.log.warn(`File search failed: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    });
  }

  /** A rewind staged in another client and not yet committed, for the open session. */
  // ------------------------------------------------------------------- goal

  /**
   * Reads the session's goal from OpenCode's goal plugin. Its RPC is briefly unavailable
   * while a folder loads, so it is tried again once; if it still cannot be reached, the
   * objective and rounds come from the goal's notices in the history (without a status).
   */
  private async loadGoal(id: string): Promise<void> {
    const dir = this.directory;
    if (!dir) return;
    const token = ++this.goalToken;
    let state: GoalState | null | undefined;
    for (let i = 0; i < 2 && state === undefined; i++) {
      try {
        state = await this.client.getGoal(dir, id);
      } catch (e) {
        if (i === 0) await delay(this.timing.goalRetryMs ?? 1000);
        else this.log.warn(`Reading the goal failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (token !== this.goalToken || this.current?.id !== id) return;
    this.goal = state ? { state, live: true } : state === null ? null : this.goalFromHistory();
    this.sink.onStateChanged();
  }

  /** The last goal set in the history, and the rounds noted since. */
  private goalFromHistory(): { state: GoalState; live: boolean } | null {
    const notes = this.transcript.items.filter(
      (i): i is Extract<TranscriptItem, { kind: "background" }> =>
        i.kind === "background" && i.source === "goal",
    );
    let set = notes.length - 1;
    while (set >= 0 && notes[set].state !== "set") set--;
    if (set < 0) return null;
    const objective = notes[set].text.split("\n")[0].trim();
    if (!objective) return null;
    return {
      state: {
        id: "",
        objective,
        status: "active",
        reason: null,
        rounds: notes.length - set - 1,
        maxRounds: null,
      },
      live: false,
    };
  }

  /** The goal header's view; null when the open session has no goal. */
  goalView(): GoalView | null {
    const g = this.goal;
    if (!g || !this.current) return null;
    return {
      objective: g.state.objective,
      status: g.live ? g.state.status : null,
      reason: g.state.reason,
      rounds: g.state.rounds,
      maxRounds: g.state.maxRounds,
    };
  }

  /** Pauses, resumes or ends (`clear`) the goal with OpenCode's own `/goal` command. */
  async goalCommand(action: "pause" | "resume" | "clear"): Promise<void> {
    const id = this.current?.id;
    if (!id) return;
    await this.runCommand("goal", action);
    // OpenCode sends the change as an event; read it back too, in case the stream missed it.
    void this.loadGoal(id);
  }

  stagedRevert(): { messageID: string; files: number } | null {
    return this.current?.revert ?? null;
  }

  /**
   * Resolves a rewind staged in another client: `apply` commits it (the hidden messages
   * are removed), `restore` clears it (they come back, and OpenCode may carry on with
   * anything still queued for the session).
   */
  async resolveRevert(action: "apply" | "restore"): Promise<void> {
    if (!this.current?.revert) return;
    const id = this.current.id;
    this.rewinding = true;
    try {
      await this.client.resolveRevert(id, action === "apply" ? "commit" : "clear");
      this.log.info(`${action === "apply" ? "Applied" : "Restored"} the staged rewind of ${id}`);
    } catch (e) {
      this.log.error("Resolving the rewind failed", e);
      this.emit([{ type: "notice", level: "error", text: friendlyError(e, "Could not change the rewind") }]);
      this.rewinding = false;
      return;
    }
    try {
      await this.openSession(id);
    } finally {
      this.rewinding = false;
    }
  }

  /**
   * Rewinds the open session to just before one of its prompts (OpenCode revert),
   * optionally restoring the files changed since, then reloads the conversation.
   * Returns the prompt's text so it can go back into the message box, or null.
   */
  async rewind(messageID: string, files: boolean): Promise<string | null> {
    const item = this.transcript.get(`user:${messageID}`);
    if (!this.current || this.busy || item?.kind !== "user") return null;
    const id = this.current.id;
    this.rewinding = true;
    try {
      await this.client.revert(id, messageID, files);
      this.log.info(`Rewound ${id} to before ${messageID}${files ? " (files restored)" : ""}`);
    } catch (e) {
      this.log.error("Rewind failed", e);
      this.emit([{ type: "notice", level: "error", text: friendlyError(e, "Could not rewind the session") }]);
      this.rewinding = false;
      return null;
    }
    try {
      await this.openSession(id);
    } finally {
      this.rewinding = false;
    }
    return item.text;
  }

  async respondPermission(requestId: string, decision: PermissionDecision, message?: string): Promise<void> {
    const item = this.transcript.get(`perm:${requestId}`);
    if (!this.current || item?.kind !== "permission" || item.status !== "pending") return;
    if (decision === "always" && !item.request.canAlways) return;
    this.emit([{ type: "permission.sending", requestId }]);
    try {
      // Reply to the session that asked: a subagent's request belongs to its own session.
      const feedback = decision === "reject" ? message?.trim() || undefined : undefined;
      await this.client.replyPermission(item.request.sessionID, requestId, decision, feedback);
      this.log.info(
        `Permission ${requestId} (${item.request.action}) answered: ${decision}${feedback ? " with instructions" : ""}`,
      );
      this.emit([{ type: "permission.resolved", requestId, decision, ...(feedback ? { feedback } : {}) }]);
    } catch (e) {
      if (e instanceof OpenCodeHttpError && e.status === 404) {
        this.emit([
          { type: "permission.resolved", requestId, decision: "expired" },
          { type: "notice", level: "info", text: "Permission request expired." },
        ]);
      } else {
        this.log.error("Permission reply failed", e);
        // Re-open the card so the user can try again.
        this.emit([
          { type: "permission.requested", request: item.request, sensitive: item.sensitive },
          {
            type: "notice",
            level: "error",
            text: friendlyError(e, "Could not answer the permission request"),
          },
        ]);
      }
    }
  }

  // -------------------------------------------------------------- approval
  //
  // Approval modes are sets of session rules (see src/shared/approval.ts). OpenCode keeps
  // them on the session; Sidecar reads them back after every change and follows
  // `session.permissions`, so the badge shows what OpenCode will actually do. The folder
  // scope is Sidecar's: the mode new sessions in the folder start in. OpenCode's config
  // files are never written.

  /** The mode new sessions in this folder start in, when one was picked for the folder. */
  folderMode(): ApprovalMode | null {
    const m = this.store.get<string>(this.key("approval"));
    return APPROVAL_MODES.find((x) => x === m) ?? null;
  }

  private rulesOf(agent: string | null | undefined): PermissionRule[] | null {
    return agent && this.agentRules ? (this.agentRules[agent] ?? null) : null;
  }

  /** The open session's rules split into its mode and the user's own rules. */
  private classified() {
    const rules = this.current?.permissions ?? [];
    const agent = this.selectedAgent ?? this.current?.agent ?? null;
    const prefer = (this.current && this.modeHints.get(this.current.id)) || this.folderMode();
    return classifyRules(rules, [this.rulesOf(agent), ...Object.values(this.agentRules ?? {})], prefer);
  }

  approvalView(): Omit<ApprovalView, "confirmAuto"> {
    const actions = new Set<string>(KNOWN_ACTIONS);
    for (const rules of Object.values(this.agentRules ?? {}))
      for (const r of rules) if (!/[*?]/.test(r.action)) actions.add(r.action);
    for (const a of this.savedActions) actions.add(a);
    const common = { folderMode: this.folderMode(), actions: [...actions].sort(), busy: this.approvalBusy };
    if (!this.current) {
      const mode = this.nextMode ?? this.folderMode() ?? "default";
      const modeRules = mode === "default" ? [] : presetRules(mode, this.rulesOf(this.selectedAgent));
      return { ...common, mode, modeRules, rules: [], session: false };
    }
    const c = this.classified();
    return { ...common, mode: c.mode, modeRules: c.modeRules, rules: c.custom, session: true };
  }

  /**
   * Switches the approval mode: the session's rules become the mode's (fitted to its
   * agent) followed by the user's own. "folder" also makes it the folder's mode for new
   * sessions. Without a session, the next one starts in it.
   */
  async setApprovalMode(mode: ApprovalMode | "default", scope: "session" | "folder"): Promise<void> {
    if (!this.directory) return;
    if (scope === "folder")
      await this.store.update(this.key("approval"), mode === "default" ? undefined : mode);
    if (!this.current) {
      this.nextMode = scope === "folder" ? null : mode;
      this.sink.onStateChanged();
      return;
    }
    const custom = this.classified().custom;
    const agent = this.selectedAgent ?? this.current.agent;
    const rules = mode === "default" ? custom : [...presetRules(mode, this.rulesOf(agent)), ...custom];
    if (mode === "default") this.modeHints.delete(this.current.id);
    else this.modeHints.set(this.current.id, mode);
    await this.writeRules(this.current.id, rules, `approval mode ${mode}`);
  }

  /** Replaces the open session's own rules (those after its mode's). */
  async setSessionRules(rules: PermissionRule[]): Promise<void> {
    if (!this.current) return;
    await this.writeRules(this.current.id, [...this.classified().modeRules, ...rules], "session rules");
  }

  /** After an agent switch, fits the session's mode to the new agent (Plan keeps not editing). */
  private async refitMode(): Promise<void> {
    if (!this.current || !this.agentRules) return;
    const c = this.classified();
    if (c.mode === "default" || c.mode === "custom") return;
    const next = [...presetRules(c.mode, this.rulesOf(this.selectedAgent)), ...c.custom];
    if (!sameRules(next, this.current.permissions ?? []))
      await this.writeRules(this.current.id, next, `approval mode ${c.mode} for ${this.selectedAgent}`);
  }

  /** Sends a session's rules and reads back what OpenCode stored. */
  private async writeRules(sessionID: string, rules: PermissionRule[], what: string): Promise<boolean> {
    this.approvalBusy = true;
    this.sink.onStateChanged();
    try {
      await this.client.setSessionPermissions(sessionID, rules);
      const stored = (await this.client.getSession(sessionID)).permissions ?? [];
      if (this.current?.id === sessionID) this.current = { ...this.current, permissions: stored };
      if (!sameRules(stored, rules)) this.log.warn(`OpenCode stored other rules than were sent (${what})`);
      this.log.info(`Set ${what} on session ${sessionID} (${stored.length} rules)`);
      return true;
    } catch (e) {
      this.log.error(`Setting ${what} failed`, e);
      this.emit([
        { type: "notice", level: "error", text: friendlyError(e, "Could not change the permission rules") },
      ]);
      return false;
    } finally {
      this.approvalBusy = false;
      this.sink.onStateChanged();
    }
  }

  /**
   * "Always allow commands like this": allows the request once and adds allow rules for
   * `patterns`. "session": on the asking session (and the open one, whose next subagents
   * inherit them). "folder": OpenCode's "always" reply saves its own patterns for the
   * folder, which are then changed to `patterns`.
   */
  async allowLike(requestId: string, patterns: string[], scope: "session" | "folder"): Promise<void> {
    const item = this.transcript.get(`perm:${requestId}`);
    if (!this.current || item?.kind !== "permission" || item.status !== "pending") return;
    const r = item.request;
    const wanted = [...new Set(patterns.map((p) => p.trim()).filter(Boolean))];
    if (!wanted.length) return;
    if (scope === "folder") return this.allowLikeInFolder(requestId, r, wanted);
    const add = wanted.map((resource): PermissionRule => ({ action: r.action, resource, effect: "allow" }));
    for (const id of new Set([r.sessionID, this.current.id])) {
      const base =
        id === this.current.id
          ? (this.current.permissions ?? [])
          : await this.client
              .getSession(id)
              .then((s) => s.permissions ?? [])
              .catch(() => null);
      if (base === null) continue;
      const next = [...base, ...add.filter((a) => !base.some((b) => sameRule(a, b)))];
      if (!(await this.writeRules(id, next, `allow rules for ${r.action}`))) return;
    }
    await this.respondPermission(requestId, "once");
  }

  private async allowLikeInFolder(
    requestId: string,
    r: Extract<TranscriptItem, { kind: "permission" }>["request"],
    wanted: string[],
  ): Promise<void> {
    if (!r.canAlways || !this.directory) return;
    let project: string | null;
    let before = new Set<string>();
    try {
      project = await this.client.projectId(this.directory);
      if (project) before = new Set((await this.client.listSavedPermissions(project)).map((x) => x.id));
    } catch (e) {
      this.log.error("Listing saved permissions failed", e);
      project = null;
    }
    await this.respondPermission(requestId, "always");
    const done = this.transcript.get(`perm:${requestId}`);
    if (!project || done?.kind !== "permission" || done.status !== "always") return;
    try {
      const added = (await this.client.listSavedPermissions(project)).filter(
        (x) => !before.has(x.id) && x.action === r.action,
      );
      // OpenCode saves one rule per save pattern; each takes the pattern typed for it, in order.
      const order = r.patterns ?? [];
      added.sort((a, b) => order.indexOf(a.resource) - order.indexOf(b.resource));
      for (let i = 0; i < added.length && i < wanted.length; i++) {
        if (added[i].resource === wanted[i]) continue;
        try {
          await this.client.updateSavedPermission(added[i].id, { resource: wanted[i] });
        } catch (e) {
          // The folder already allows that pattern: the narrower copy is not needed.
          if (e instanceof OpenCodeHttpError && e.status === 409)
            await this.client.removeSavedPermission(added[i].id);
          else throw e;
        }
      }
      this.log.info(`Saved ${Math.min(added.length, wanted.length)} folder rule(s) for ${r.action}`);
    } catch (e) {
      this.log.error("Changing the saved rule failed", e);
      this.emit([
        {
          type: "notice",
          level: "error",
          text: friendlyError(e, "Allowed always, but could not change the saved pattern"),
        },
      ]);
    }
  }

  // ------------------------------------------------------------------ forms

  /** Validates and submits an answer to an OpenCode form/question. Returns an error message on failure. */
  async answerForm(formId: string, answer: FormAnswer): Promise<string | null> {
    const item = this.transcript.get(`form:${formId}`);
    if (!this.current || item?.kind !== "form" || item.status !== "pending")
      return "This question is no longer pending.";
    const checked = validateAnswer(item.form, answer);
    if (!checked.ok) return checked.error;
    this.emit([{ type: "form.sending", formId }]);
    try {
      await this.client.replyForm(item.form.sessionID, formId, checked.answer);
      this.log.info(`Form ${formId} answered (${Object.keys(checked.answer).length} field(s))`);
      this.emit([{ type: "form.resolved", formId, status: "answered", answer: checked.answer }]);
      return null;
    } catch (e) {
      if (e instanceof OpenCodeHttpError && e.status === 404) {
        this.emit([
          { type: "form.resolved", formId, status: "expired", answer: null },
          { type: "notice", level: "info", text: "This question expired before it was answered." },
        ]);
        return null;
      }
      this.log.error("Form reply failed", e);
      this.emit([{ type: "form.resolved", formId, status: "pending", answer: null }]);
      return friendlyError(e, "Could not send the answer");
    }
  }

  async cancelForm(formId: string): Promise<void> {
    const item = this.transcript.get(`form:${formId}`);
    if (!this.current || item?.kind !== "form" || item.status !== "pending") return;
    this.emit([{ type: "form.sending", formId }]);
    try {
      await this.client.cancelForm(item.form.sessionID, formId);
      this.emit([{ type: "form.resolved", formId, status: "cancelled", answer: null }]);
    } catch (e) {
      const expired = e instanceof OpenCodeHttpError && e.status === 404;
      if (!expired) this.log.error("Form cancel failed", e);
      this.emit([{ type: "form.resolved", formId, status: expired ? "expired" : "pending", answer: null }]);
    }
  }

  // ----------------------------------------------------------------- budget

  /** "Continue once": one explicit override for the current task; the workspace budget is unchanged. */
  async budgetContinueOnce(budgetItemId: string): Promise<boolean> {
    if (this.busy || !this.current) return false;
    this.log.info("Budget: continue once (one-time override)");
    return this.continueTask(budgetItemId, "continued", this.budget.continueOnce());
  }

  /** Continues a stopped task; when the prompt cannot be sent, the card and the budget stay as they were. */
  private async continueTask(
    budgetItemId: string,
    resolution: "continued" | "increased",
    undo: () => void,
  ): Promise<boolean> {
    const view = this.viewSeq;
    const sent = await this.dispatch({ text: CONTINUE_TEXT, files: [] });
    if (view !== this.viewSeq) return sent;
    if (sent) this.emit([{ type: "budget.resolved", id: budgetItemId, resolution }]);
    else {
      undo();
      this.sink.onStateChanged();
    }
    return sent;
  }

  /** Raises the workspace budget one level and continues the task. */
  async budgetIncrease(budgetItemId: string): Promise<boolean> {
    if (this.busy || !this.current) return false;
    const level = nextLevel(this.budget.level);
    if (level === this.budget.level) {
      // Already at the largest preset: behaves like one override.
      return this.budgetContinueOnce(budgetItemId);
    }
    const key = this.key("budget");
    const sent = await this.continueTask(budgetItemId, "increased", this.budget.increaseTo(level));
    if (sent) {
      await this.store.update(key, level);
      this.log.info(`Budget increased to ${level}`);
    }
    return sent;
  }

  async budgetNewSession(budgetItemId: string): Promise<void> {
    this.emit([{ type: "budget.resolved", id: budgetItemId, resolution: "new-session" }]);
    await this.newSession();
  }

  private checkBudget(signal: ReturnType<BudgetTracker["evaluate"]>): void {
    if (signal.kind === "warning") {
      this.deferred.push({
        type: "budget",
        id: `budget:${++this.budgetSeq}`,
        state: "warning",
        text: this.strings().budgetWarning,
      });
    } else if (signal.kind === "exceeded") {
      const v = this.budget.view();
      const id = `budget:${++this.budgetSeq}`;
      this.taskStopReason = "budget";
      this.notify("budget-stopped", `budget:${this.current?.id}:${this.budgetSeq}`);
      // Reached by its subagents after the agent's own turn: no run is left to end the task.
      if (!this.busy && this.task) this.task = { ...this.task, status: "budget-stopped" };
      // Interrupting an edit could leave a file half written: let the edits running now
      // finish, then stop before the agent's next step.
      const edits = this.stopping ? [] : this.runningEdits();
      const why = signal.projected ? ", the next step would cross it" : "";
      const then = edits.length ? `stopping after ${edits.length} edit(s)` : "interrupting";
      this.log.warn(
        `Budget ${v.level} reached (${signal.metric}${why}): cost=${v.taskCost ?? "n/a"} steps=${v.taskSteps}; ${then}`,
      );
      if (edits.length) {
        const file = edits.length === 1 ? edits[0].file : `${edits.length} files`;
        this.clearDrain();
        this.budgetDrain = {
          id,
          tools: new Set(edits.map((e) => e.id)),
          file,
          // An edit that never reports back must not keep the agent going.
          timer: setTimeout(() => this.finishDrain(), this.timing.budgetDrainMs ?? 30_000),
        };
        this.deferred.push({
          type: "budget",
          id,
          state: "warning",
          text: this.strings().budgetStopping(file),
        });
        return;
      }
      this.deferred.push({ type: "budget", id, state: "stopped", text: this.strings().budgetStopped });
      this.stopForBudget();
    }
  }

  /** Stops the agent and its subagents, which would go on spending without it. */
  private stopForBudget(): void {
    if (this.busy && !this.stopping) void this.stop();
    for (const v of this.subagents.views())
      if (v.status === "running" || v.status === "waiting") void this.stopSubagent(v.sessionID);
  }

  /** What the open session's subagents cost so far, their own subagents' included. */
  private subagentCost(): number {
    return this.subagents.views().reduce((sum, v) => sum + (v.cost ?? 0), 0);
  }

  /**
   * OpenCode ends a run at its agent's `steps` with a text-only summary and reports it as
   * succeeded. When the run that just ended did, the task goes on in a new run counted
   * together with it, unless Budget Guard's limit is reached. True when it goes on.
   */
  private continuePastCap(outcome: "succeeded" | "failed" | "interrupted", stopped: boolean): boolean {
    // Stop pressed as the run ended still means stop.
    if (stopped || outcome !== "succeeded" || !this.ownRun || !this.current || this.taskStopReason)
      return false;
    const agent = this.agents?.find((a) => a.id === (this.run.agent ?? this.selectedAgent));
    const cap = agent?.steps;
    if (!agent || !cap || (this.run.steps !== cap && this.run.sinceUser !== cap)) return false;
    if (this.budget.isExceeded()) return false;
    // A queued message is what the user wants next, and an active goal continues by itself.
    if (this.pending.length || this.goal?.state.status === "active") return false;
    if (!this.defaults().continuePastAgentSteps) {
      this.deferred.push({
        type: "notice",
        level: "info",
        text: this.strings().agentStepsStopped(agent.name, cap),
      });
      return false;
    }
    if (this.budget.limitReached()) {
      // The run ended before Budget Guard had to stop it, but the task has no budget left.
      this.taskStopReason = "budget";
      const id = `budget:${++this.budgetSeq}`;
      this.deferred.push({ type: "budget", id, state: "stopped", text: this.strings().budgetStopped });
      this.notify("budget-stopped", `budget:${this.current.id}:${this.budgetSeq}`);
      if (this.task) this.task = { ...this.task, status: "budget-stopped" };
      return true;
    }
    const v = this.budget.view();
    const of = v.limits.maxSteps === null ? null : v.limits.maxSteps * v.allowance;
    this.deferred.push({
      type: "notice",
      level: "info",
      text: this.strings().agentStepsContinued(agent.name, cap, v.taskSteps, of),
    });
    this.log.info(`${agent.id} reached OpenCode's limit of ${cap} steps: continuing the task`);
    const id = this.current.id;
    this.budget.carryOn();
    // After this batch of events, so the end of the run is shown before the next one starts.
    queueMicrotask(() => void this.startNextRun(id));
    return true;
  }

  private async startNextRun(id: string): Promise<void> {
    // The user was faster (another message or session): their choice stands.
    if (this.disposed || this.busy || this.current?.id !== id) return this.budget.carryOn(false);
    if (await this.dispatch({ text: CONTINUE_TEXT, files: [] })) return;
    this.budget.carryOn(false);
    if (this.current?.id !== id) return;
    this.finishTask("failed");
    this.sink.onStateChanged();
  }

  /** Edit calls of the open session and its subagents that are writing now, with each one's file. */
  private runningEdits(): Array<{ id: string; file: string }> {
    const out: Array<{ id: string; file: string }> = [];
    for (const i of this.transcript.items) {
      if (i.kind !== "tool" || i.category !== "edit" || i.status !== "running") continue;
      out.push({ id: i.id.slice("tool:".length), file: this.displayPath(i.detail.path) ?? i.title });
    }
    for (const v of this.subagents.views())
      for (const c of this.stuck.runningCalls(v.sessionID)) {
        if (categorize(c.name) !== "edit") continue;
        const d = describeTool(c.name, c.input);
        out.push({ id: c.id, file: this.displayPath(d.path ?? undefined) ?? d.title });
      }
    return out;
  }

  /** A path as the user knows it: relative to the open folder when it is inside it. */
  private displayPath(path: string | undefined): string | null {
    if (!path) return null;
    const dir = this.directory?.replace(/[\\/]+$/, "");
    if (dir && sameDirectory(path.slice(0, dir.length), dir) && /^[\\/]/.test(path.slice(dir.length)))
      return path.slice(dir.length + 1).replace(/\\/g, "/");
    return path.replace(/\\/g, "/");
  }

  /** The held-back budget stop: the edits are done (or took too long), stop the agent now. */
  private finishDrain(): void {
    const d = this.budgetDrain;
    if (!d) return;
    this.clearDrain();
    this.emit([
      { type: "budget", id: d.id, state: "stopped", text: this.strings().budgetStoppedAfter(d.file) },
    ]);
    this.stopForBudget();
  }

  /** An edit ended: when it was the last one a held-back stop waits for, stop before the next step. */
  private editDone(toolId: string): void {
    if (this.budgetDrain?.tools.delete(toolId) && this.budgetDrain.tools.size === 0)
      queueMicrotask(() => this.finishDrain());
  }

  /** The agent ended by itself while its last edits finished: the card says it stopped. */
  private closeDrain(): void {
    const d = this.budgetDrain;
    if (!d) return;
    this.clearDrain();
    const text = this.strings().budgetStoppedAfter(d.file);
    this.deferred.push({ type: "budget", id: d.id, state: "stopped", text });
    this.stopForBudget();
  }

  private clearDrain(): void {
    if (this.budgetDrain) clearTimeout(this.budgetDrain.timer);
    this.budgetDrain = null;
  }

  // ----------------------------------------------------------------- events

  /** Notes a session starting or finishing work; true when a listed session changed. */
  private trackRunning(sessionID: string, events: UiEvent[]): boolean {
    let changed = false;
    for (const ev of events) {
      if (ev.type === "session.busy" && !this.running.has(sessionID)) {
        this.running.add(sessionID);
        changed = true;
      } else if (ev.type === "session.idle" && this.running.delete(sessionID)) changed = true;
    }
    return changed && this.sessions.some((s) => s.id === sessionID);
  }

  /** Entry point for every raw event from the OpenCode event stream. */
  handleRawEvent(raw: unknown): void {
    if (this.disposed) return;
    if (isCatalogEvent(raw)) this.scheduleCatalogRefresh();
    if (isMcpEvent(raw, this.directory)) this.sink.onMcpChanged?.();
    const env = this.normalizer.normalize(raw);
    if (!env) return;
    if (env.sessionsChanged && (env.directory === null || sameDirectory(env.directory, this.directory)))
      this.scheduleSessionsRefresh();
    if (env.sessionID && this.trackRunning(env.sessionID, env.events)) this.sink.onStateChanged();
    // A side question's session and its subagents never reach the main conversation.
    if (env.sessionID && env.parentID && this.asideIds.has(env.parentID)) this.asideIds.add(env.sessionID);
    if (env.sessionID && this.asideIds.has(env.sessionID)) {
      this.applyAside(env.sessionID, env.events);
      return;
    }
    if (env.sessionID) this.watchEvents(raw, env);
    // The open session's own events are kept as they are applied (see emit).
    if (this.load && env.sessionID && env.sessionID !== this.current?.id) {
      this.load.events.push(env);
      if (env.sessionID === this.load.id)
        for (const ev of env.events)
          if (ev.type === "session.busy" || ev.type === "session.idle")
            this.load.busy = ev.type === "session.busy";
    }
    if (!this.current || !env.sessionID) return;
    const root = this.current.id;
    // A prompt, command or notice (a goal's kickoff, a subagent's report) that starts a run.
    const queued = env.sessionID === root && !this.execActive ? enqueuedId(raw) : null;
    if (queued && !this.deliveredEarly.has(queued)) this.undelivered.add(queued);
    if (env.parentID && this.subagents.created(env.sessionID, env.parentID, root, env.created))
      this.sink.onStateChanged();
    if (env.events.length === 0) return;
    // When the session or one of its subagents stops, a request may have closed without a reply event.
    if (env.events.some((ev) => ev.type === "session.idle")) void this.closeStaleRequests(root);
    if (env.sessionID === root) {
      this.emit(env.events);
      this.observeStuck(root, env.events);
      return;
    }
    if (!this.subagents.has(env.sessionID)) return;
    const wasActive = this.subagentsActive();
    // A subagent working is progress for the session waiting on it.
    this.stuck.touch(root, this.now());
    const stuckChanged = this.observeStuck(env.sessionID, env.events);
    if (this.subagents.apply(env.sessionID, env.events) || stuckChanged) this.sink.onStateChanged();
    for (const ev of env.events) {
      if (ev.type === "tool.completed" || ev.type === "tool.failed") this.editDone(ev.toolId);
      if (ev.type === "usage.session") this.checkBudget(this.budget.recordSubagentCost(this.subagentCost()));
    }
    this.flushDeferred();
    // A subagent's own output and lifecycle stay in its session; only the requests that
    // block the open session's run are shown here.
    const requests = env.events.filter(isInputRequest);
    if (requests.length > 0) this.emit(requests);
    if (this.viewer?.id === env.sessionID && !this.viewer.loading) {
      const now = Date.now();
      const stamped = env.events.map((ev) => stampTime(ev, now));
      for (const ev of stamped) this.viewer.transcript.apply(ev);
      this.sink.onSubagentEvents?.(env.sessionID, stamped);
    }
    // The open session can finish its turn while subagents work; report completion once they are done.
    if (wasActive && !this.subagentsActive() && !this.busy && this.task?.status === "completed")
      this.notify("completed", `completed:${this.task.id}:${this.execSeq}`);
  }

  private now(): number {
    return (this.timing.now ?? Date.now)();
  }

  /** Feeds a session's events to the stuck check; true when a subagent's row changed. */
  private observeStuck(sessionID: string, events: UiEvent[]): boolean {
    let changed = false;
    for (const c of this.stuck.observe(sessionID, events, this.now()))
      changed = this.showStuck(c.sessionID, c.finding) || changed;
    return changed;
  }

  /** Busy sessions that sent nothing for the stall time get a card (or their subagent row a note). */
  checkStalls(): void {
    if (this.disposed || !this.current) return;
    let changed = false;
    // A request the user has not answered yet (also a subagent's) is not the agent's stall.
    // Neither is a quiet build or test run in one of its subagents.
    const waiting = (id: string) => this.pendingRequestCount() > 0 || this.shellBelow(id);
    for (const c of this.stuck.stalls(this.now(), waiting))
      changed = this.showStuck(c.sessionID, c.finding) || changed;
    if (changed) this.sink.onStateChanged();
  }

  /** True while a subagent started below the session runs a shell command. */
  private shellBelow(id: string): boolean {
    const below = new Set([id]);
    // Parents come before their own subagents.
    for (const v of this.subagents.views()) if (below.has(v.parentID)) below.add(v.sessionID);
    below.delete(id);
    return [...below].some((s) => this.stuck.runningCalls(s).some((c) => categorize(c.name) === "shell"));
  }

  /**
   * Shows what the stuck check found: a card in the open session's timeline, updated while
   * the loop grows and hidden once it is over, or a note on a subagent's row.
   */
  private showStuck(sessionID: string, finding: StuckFinding | null): boolean {
    const view = finding ? this.stuckView(finding) : null;
    if (sessionID !== this.current?.id) return this.subagents.setStuck(sessionID, view);
    if (!view) {
      const id = this.stuckCard;
      this.stuckCard = null;
      if (id) this.emit([{ type: "stuck.resolved", id, resolution: "moved-on" }]);
      return false;
    }
    if (!this.stuckCard) {
      this.stuckCard = `stuck:${++this.stuckSeq}`;
      this.log.warn(`The agent seems stuck (${view.reason}, ${view.calls.length} call(s))`);
    }
    this.emit([{ type: "stuck", id: this.stuckCard, sessionID, stuck: view }]);
    return false;
  }

  private stuckView(f: StuckFinding): StuckView {
    if (f.kind === "stall")
      return { reason: "stall", calls: [], count: 0, minutes: Math.max(1, Math.round(f.idleMs / 60_000)) };
    const name = (c: { tool: string; arg: string | null; path: boolean }) =>
      c.arg ? `${c.tool} ${c.path ? (this.displayPath(c.arg) ?? c.arg) : c.arg}` : c.tool;
    const calls = f.kind === "repeat" ? [name(f.call)] : [name(f.call), name(f.other)];
    return { reason: f.kind, calls, count: f.count, minutes: 0 };
  }

  /** Stop or Dismiss on a stuck card (the open session) or on a subagent's row. */
  async stuckAction(sessionID: string, action: "stop" | "dismiss"): Promise<void> {
    const root = this.current?.id;
    if (!root) return;
    if (sessionID !== root) {
      if (!this.subagents.has(sessionID)) return;
      this.stuck.dismiss(sessionID);
      if (this.subagents.setStuck(sessionID, null)) this.sink.onStateChanged();
      if (action === "stop") await this.stopSubagent(sessionID);
      return;
    }
    const id = this.stuckCard;
    this.stuck.dismiss(root);
    this.stuckCard = null;
    if (id)
      this.emit([{ type: "stuck.resolved", id, resolution: action === "stop" ? "stopped" : "dismissed" }]);
    if (action === "stop") await this.stop();
  }

  /**
   * Marks as expired the waiting requests OpenCode no longer has open, so the dock and
   * the badge never wait on something nobody can answer (e.g. a subagent's request
   * dropped when the subagent ended, which sends no reply event).
   */
  private async closeStaleRequests(root: string): Promise<void> {
    const waiting = this.transcript.items.filter(
      (i): i is Extract<TranscriptItem, { kind: "permission" | "form" }> =>
        (i.kind === "permission" || i.kind === "form") && i.status === "pending",
    );
    if (!waiting.length) return;
    const sessionOf = (i: (typeof waiting)[number]) =>
      i.kind === "permission" ? i.request.sessionID : i.form.sessionID;
    const open = new Set<string>();
    for (const sessionID of new Set(waiting.map(sessionOf))) {
      try {
        const [permissions, forms] = await Promise.all([
          this.client.listPermissions(sessionID),
          this.client.listForms(sessionID),
        ]);
        for (const p of permissions) open.add(p.id);
        for (const f of forms) open.add(f.id);
      } catch {
        // Unknown: keep that session's requests rather than closing a live one.
        for (const i of waiting)
          if (sessionOf(i) === sessionID) open.add(i.kind === "permission" ? i.request.id : i.form.id);
      }
    }
    if (this.disposed || this.current?.id !== root) return;
    const stale: UiEvent[] = [];
    for (const i of waiting) {
      const now = this.transcript.get(i.id);
      if (now?.kind !== i.kind || now.status !== "pending") continue; // answered meanwhile
      if (i.kind === "permission" && !open.has(i.request.id))
        stale.push({ type: "permission.resolved", requestId: i.request.id, decision: "expired" });
      if (i.kind === "form" && !open.has(i.form.id))
        stale.push({ type: "form.resolved", formId: i.form.id, status: "expired", answer: null });
    }
    if (stale.length) {
      this.log.info(`Closed ${stale.length} request(s) OpenCode no longer has open`);
      this.emit(stale);
      this.sink.onStateChanged();
    }
  }

  /** Called when the event stream reconnects; resynchronizes the open session. */
  async resync(): Promise<void> {
    // What background sessions wait on is read again: nothing that changed meanwhile is notified.
    this.scanned.clear();
    if (this.current) await this.openSession(this.current.id);
    // Also with a session open: the others may have finished while the stream was down.
    await this.refreshSessions();
  }

  /** Inbox bookkeeping; returns the events to forward to the transcript. */
  private applyInbox(ev: Extract<UiEvent, { type: `inbox.${string}` }>): UiEvent[] {
    switch (ev.type) {
      case "inbox.enqueued":
        if (this.transcript.has(`user:${ev.id}`)) return [];
        if (this.deliveredEarly.delete(ev.id)) {
          this.trackUserMessage(
            ev.id,
            ev.raw ?? ev.text,
            ev.delivery === "queue" || !this.task || !this.execActive,
          );
          return [
            { type: "user.message", id: ev.id, text: ev.text, attachments: ev.attachments, raw: ev.raw },
          ];
        }
        if (!this.pending.some((p) => p.id === ev.id)) {
          // Queued items and prompts sent while idle start a task; steering joins the running one.
          this.pendingStartsTask.set(ev.id, ev.delivery === "queue" || !this.execActive);
          this.pending = [
            ...this.pending,
            { id: ev.id, text: ev.text, raw: ev.raw, attachments: ev.attachments, delivery: ev.delivery },
          ];
        }
        return [];
      case "inbox.delivered": {
        this.undelivered.delete(ev.id);
        const item = this.pending.find((p) => p.id === ev.id);
        this.pending = this.pending.filter((p) => p.id !== ev.id);
        if (!item) {
          this.deliveredEarly.add(ev.id);
          return [];
        }
        const starts = this.pendingStartsTask.get(item.id) ?? (item.delivery === "queue" || !this.task);
        this.pendingStartsTask.delete(item.id);
        // Retry starts a failed run again with what started it: a queued message, not a steer.
        const payload = this.waitingPayloads.get(item.id);
        this.waitingPayloads.delete(item.id);
        if (starts && payload) this.lastStart = { payload };
        else if (starts && item.delivery === "queue") this.lastStart = null;
        this.trackUserMessage(item.id, item.raw ?? item.text, starts);
        return [
          {
            type: "user.message",
            id: item.id,
            text: item.text,
            attachments: item.attachments,
            raw: item.raw,
          },
        ];
      }
      case "inbox.cancelled":
        this.undelivered.delete(ev.id);
        this.pending = this.pending.filter((p) => p.id !== ev.id);
        this.pendingStartsTask.delete(ev.id);
        this.waitingPayloads.delete(ev.id);
        return [];
      case "inbox.delivery":
        this.pending = this.pending.map((p) => (p.id === ev.id ? { ...p, delivery: ev.delivery } : p));
        if (this.pendingStartsTask.has(ev.id))
          this.pendingStartsTask.set(ev.id, ev.delivery === "queue" || !this.execActive);
        return [];
    }
  }

  private applyLocal(ev: UiEvent, replay = false): UiEvent[] {
    const out: UiEvent[] = [ev];
    switch (ev.type) {
      case "session.busy":
        this.busy = true;
        this.execActive = true;
        this.execSeq++;
        this.run = { steps: 0, sinceUser: 0, agent: null };
        this.budget.startTask(this.sessionCost ?? 0, this.subagentCost());
        // Its subagents' report woke an agent whose budget is used up.
        if (this.budget.isExceeded() && !this.stopping) void this.stop();
        break;
      case "session.idle": {
        const stopped = this.stopping;
        this.busy = false;
        this.stopping = false;
        this.execActive = false;
        this.undelivered.clear();
        if (this.subagentsActive()) this.budget.waitForSubagents();
        else this.budget.endTask();
        clearTimeout(this.stopTimer);
        this.closeDrain();
        if (!replay) {
          if (!this.continuePastCap(ev.outcome, stopped)) this.finishTask(ev.outcome);
          // Its subagents' report starts the next run of the same task.
          if (!this.subagentsActive()) this.ownRun = false;
          void this.refreshQuota();
        }
        break;
      }
      case "tool.completed":
      case "tool.failed":
        this.editDone(ev.toolId);
        break;
      case "permission.requested":
        if (!replay)
          this.notify(
            "needs-input",
            `input:${ev.request.id}`,
            permissionDetail(ev.request.action, ev.request.resources),
          );
        break;
      case "form.requested":
        if (!replay) {
          // The first question the form asks says more than its title ("Questions").
          const first = ev.form.fields.find((f) => f.title)?.title;
          this.notify("needs-input", `input:${ev.form.id}`, oneLine(`a question: ${first ?? ev.form.title}`));
        }
        break;
      case "session.renamed":
        if (this.current) this.current = { ...this.current, title: ev.title };
        break;
      case "session.reverted":
        // Another client rewound the session; Sidecar's own rewind reloads by itself.
        if (!replay && !this.rewinding && this.current) {
          const id = this.current.id;
          clearTimeout(this.revertTimer);
          this.revertTimer = setTimeout(() => {
            if (this.current?.id === id && !this.rewinding) void this.openSession(id);
          }, 300);
        }
        break;
      case "session.selection":
        // Follow an agent or model chosen in another client (the TUI, another window).
        if (this.current && this.staleEcho(this.current.id, ev)) break;
        if (ev.agent && this.agents?.some((a) => a.id === ev.agent)) {
          const changed = this.selectedAgent !== ev.agent;
          this.selectedAgent = ev.agent;
          if (changed && !replay) void this.refitMode();
        }
        if (ev.modelKey && this.models?.some((m) => m.key === ev.modelKey)) {
          this.selectedModel = ev.modelKey;
          const variants = this.models.find((m) => m.key === ev.modelKey)?.variants ?? [];
          this.selectedVariant = ev.variant && variants.includes(ev.variant) ? ev.variant : null;
        }
        break;
      case "session.permissions":
        // Rules set by Sidecar, the TUI or another client: the badge follows them.
        if (this.current) this.current = { ...this.current, permissions: ev.rules };
        break;
      case "goal.changed":
        // Set, advanced, stopped, achieved or cleared, in Sidecar or another client.
        this.goalToken++;
        this.goal = ev.goal ? { state: ev.goal, live: true } : null;
        break;
      case "user.message":
        if (this.firstUserText === null) this.firstUserText = ev.text;
        this.run.sinceUser = 0;
        break;
      case "step.started":
        this.run.agent = ev.agent ?? this.run.agent;
        // The model has the messages: none is waiting for delivery any more.
        this.undelivered.clear();
        if (!replay) this.checkBudget(this.budget.stepStarted());
        break;
      case "usage.step":
        this.undelivered.clear();
        this.lastStep = {
          tokens: ev.tokens,
          modelKey: ev.modelKey,
          at: ev.time ?? (replay ? null : Date.now()),
        };
        this.steps++;
        this.ledger.add(ev);
        if (!replay) {
          this.run.steps++;
          this.run.sinceUser++;
          this.checkBudget(this.budget.recordStep(FINAL_STEP.has(ev.finish ?? "")));
          this.checkContext();
        }
        break;
      case "usage.session":
        this.undelivered.clear();
        this.sessionCost = ev.cost;
        if (!replay) this.checkBudget(this.budget.recordCost(ev.cost));
        break;
      case "session.error": {
        // A run that fails before its first step (no such model) names no model: it was
        // the session's.
        const modelKey = ev.modelKey ?? this.current?.modelKey ?? null;
        const model = this.models?.find((m) => m.key === modelKey);
        const providerID = model?.providerID ?? modelKey?.split("/")[0] ?? null;
        const providerName =
          model?.providerName ?? this.providers?.find((p) => p.id === providerID)?.name ?? providerID;
        const raw = ev.error ?? { type: "unknown", message: ev.message, status: null, body: null };
        const friendly = classifyError(raw, { modelName: model?.name ?? null, providerName });
        if (!replay) {
          this.log.error(`OpenCode run failed: ${describeForLog(raw, { providerID, modelKey })}`);
        }
        const provider =
          providerID && providerName
            ? { id: integrationOf(providerID, this.providers), name: providerName }
            : null;
        if (provider && !replay && PROVIDER_KINDS.has(friendly.kind))
          this.providerErrors.set(provider.id, `${friendly.title} ${friendly.detail}`.trim());
        const actions = friendly.actions.filter(
          (a) => (a !== "retry" || (!replay && this.lastStart !== null)) && (a !== "reauth" || provider),
        );
        const replaced: UiEvent = {
          type: "error",
          id: `error:${++this.errorSeq}`,
          title: friendly.title,
          detail: friendly.detail,
          actions,
          ...(provider && actions.includes("reauth") ? { provider } : {}),
        };
        out[0] = replaced;
        break;
      }
      case "inbox.enqueued":
      case "inbox.delivered":
      case "inbox.cancelled":
      case "inbox.delivery": {
        const forwarded = this.applyInbox(ev);
        for (const f of forwarded)
          if (f.type === "user.message" && this.firstUserText === null) this.firstUserText = f.text;
        out.splice(0, 1, ...forwarded);
        break;
      }
      case "form.resolved":
        if (ev.status === "answered" && ev.answer) {
          const item = this.transcript.get(`form:${ev.formId}`);
          if (item?.kind === "form")
            this.log.info(`Form answered: ${summarizeAnswer(item.form, ev.answer).length} chars`);
        }
        break;
      default:
        break;
    }
    // Live events carry no time; stamp them here so the host's and the webview's
    // transcripts agree. Replayed history keeps OpenCode's stored times.
    if (!replay) {
      const now = Date.now();
      for (let i = 0; i < out.length; i++) out[i] = stampTime(out[i], now);
    }
    for (let i = 0; i < out.length; i++) {
      const e = out[i];
      const ids = this.transcript.apply(e);
      if (replay || e.type !== "session.idle") continue;
      // The view may have been opened mid-turn, without the turn's earlier steps.
      const turn = ids
        .map((id) => this.transcript.get(id))
        .filter((x): x is TranscriptItem => x?.kind === "turn-summary" || x?.kind === "turn-meta");
      out[i] = { ...e, turn };
    }
    return out;
  }

  // ------------------------------------------------------------- current task

  /**
   * Records a delivered user message: a new task, a steer into the running
   * task, or a Budget Guard continuation of the same task.
   */
  private trackUserMessage(id: string, raw: string, startsTask: boolean): void {
    if (raw === CONTINUE_TEXT && this.task) {
      this.task = { ...this.task, status: "running" };
      this.taskStopReason = null;
      return;
    }
    if (startsTask || !this.task) {
      this.task = { id, raw, status: "running", steer: null };
      this.taskStopReason = null;
    } else {
      this.task = { ...this.task, steer: raw };
    }
  }

  private finishTask(outcome: "succeeded" | "failed" | "interrupted"): void {
    if (!this.task) return;
    const ended = taskStatus(outcome);
    const status = ended === "stopped" && this.taskStopReason === "budget" ? "budget-stopped" : ended;
    this.task = { ...this.task, status };
    // While subagents still work the task is not done; they report back and wake the session.
    if (outcome === "succeeded" && !this.subagentsActive())
      this.notify("completed", `completed:${this.task.id}:${this.execSeq}`);
    else if (outcome === "failed") this.notify("failed", `failed:${this.task.id}:${this.execSeq}`);
    // A user Stop or a budget stop is never reported as completed.
  }

  private notify(kind: TaskNotice["kind"], key: string, detail?: string): void {
    if (this.notified.has(key) || !this.sink.onTaskNotice) return;
    this.notified.add(key);
    this.sink.onTaskNotice({
      kind,
      key,
      summary: this.task ? summarizeTask(this.task.raw) : "",
      sessionTitle: this.currentTitle(),
      ...(detail ? { detail } : {}),
    });
  }

  /** Permission requests and questions waiting for an answer (the main session and its subagents). */
  pendingRequestCount(): number {
    return this.transcript.items.filter(
      (i) => (i.kind === "permission" || i.kind === "form") && i.status === "pending",
    ).length;
  }

  /** View model for the Current / Last Task bar; null for an empty session. */
  taskView(): TaskView | null {
    const t = this.task;
    if (!t) return null;
    const working = this.busy || this.subagentsActive();
    const waiting =
      working &&
      this.transcript.items.some(
        (i) =>
          (i.kind === "permission" && i.status === "pending") ||
          (i.kind === "form" && i.status === "pending"),
      );
    const queued = this.pending.filter((p) => p.delivery === "queue");
    return {
      id: t.id,
      label: working ? "current" : "last",
      summary: summarizeTask(t.raw) || "(empty prompt)",
      status: waiting ? "waiting" : working ? "running" : t.status,
      steer: t.steer ? summarizeTask(t.steer) : null,
      next: queued.length
        ? { summary: summarizeTask(queued[0].raw ?? queued[0].text), more: queued.length - 1 }
        : null,
      chars: t.raw.length,
      lines: t.raw.split("\n").length,
    };
  }

  private checkContext(): void {
    const pct = this.defaults().contextWarnPercent ?? 80;
    const u = this.usage();
    if (!pct || this.contextWarned || !u?.contextTokens || !u.contextLimit) return;
    const used = Math.round((u.contextTokens / u.contextLimit) * 100);
    if (used >= pct) {
      this.contextWarned = true;
      this.deferred.push({ type: "notice", level: "info", text: this.strings().contextWarning(used) });
    }
  }

  private emit(events: UiEvent[]): void {
    if (this.load && this.load.id === this.current?.id) {
      this.load.events.push({ sessionID: this.load.id, events, parentID: null, created: null });
      for (const ev of events)
        if (ev.type === "session.busy" || ev.type === "session.idle")
          this.load.busy = ev.type === "session.busy";
    }
    let stateChanged = false;
    let changesDirty = false;
    const forwarded: UiEvent[] = [];
    for (const ev of events) {
      // Requests too: the badge on Sidecar's icon counts the ones waiting.
      if (/^(session\.|usage\.|inbox\.|budget|goal\.|permission\.|form\.)/.test(ev.type)) stateChanged = true;
      if (ev.type === "files.changed" || ev.type === "session.idle") changesDirty = true;
      forwarded.push(...this.applyLocal(ev));
    }
    if (forwarded.length) this.sink.onEvents(forwarded);
    if (stateChanged) this.sink.onStateChanged();
    if (changesDirty) this.scheduleChangesRefresh();
    this.flushDeferred();
  }

  /** Canonical Markdown of an assistant message (for Copy), or null when not copyable yet. */
  copyText(itemId: string): string | null {
    const item = this.transcript.get(itemId);
    if (item?.kind !== "assistant") return null;
    if (item.streaming && this.busy) return null;
    return item.text;
  }

  // ---------------------------------------------------------------- changes

  private scheduleChangesRefresh(): void {
    clearTimeout(this.changesTimer);
    this.changesTimer = setTimeout(() => void this.refreshChanges(), this.timing.debounceMs);
  }

  /** User message ids of the loaded session, oldest first. */
  private userMessageIds(): string[] {
    return this.transcript.items.filter((i) => i.kind === "user").map((i) => i.id.slice("user:".length));
  }

  /** Changed files that no step of the agent or its subagents changed, as OpenCode recorded them. */
  outsideChanges: ReadonlySet<string> = new Set();
  /** The changes cover only part of the session: its first or last prompt could not be found. */
  changesPartial = false;
  private changesToken = 0;
  /** What `refreshChanges` read of the open session: its first prompt, and the step files by session. */
  private changesOf: ChangesCache | null = null;

  /**
   * The range of the session's diff: its first prompt to its last. A long session has only
   * its newest messages loaded, so an end that is not among them is asked for.
   */
  private async changesRange(
    id: string,
    of: ChangesCache,
  ): Promise<{ range: { from?: string; to?: string; full: true }; partial: boolean }> {
    const users = this.userMessageIds();
    const edge = (e: "first" | "last") => this.client.edgeUserMessage(id, e).catch(() => null);
    if (!this.historyMore) {
      if (!users.length) return { range: { full: true }, partial: !!this.historyError };
      const to = users.length > 1 ? users[users.length - 1] : undefined;
      return { range: { from: users[0], to, full: true }, partial: false };
    }
    of.first ??= await edge("first");
    const from = of.first ?? users[0];
    const last = users[users.length - 1] ?? (await edge("last"));
    if (!from) return { range: { full: true }, partial: true };
    return {
      range: { from, to: last && last !== from ? last : undefined, full: true },
      partial: !of.first || !last,
    };
  }

  /** The files one session's steps changed; after the first time only the newest messages are read. */
  private async stepFilesOf(session: string, done: boolean, of: ChangesCache): Promise<StepRecord | null> {
    const cached = of.steps.get(session);
    if (cached?.done && done) return cached;
    const idOf = (m: unknown) => (m as { id?: string } | null)?.id ?? null;
    const known = (list: unknown[]) => !!cached?.seen && list.some((m) => idOf(m) === cached.seen);
    let page = await this.client.listHistory(session, 100);
    if (page.more && !known(page.messages))
      page = await this.client.listHistory(session, MAX_REWIND_MESSAGES);
    const joined = known(page.messages);
    // Too long to read whole: nothing is said about whose changes they are.
    if (page.more && !joined) return null;
    const files = recordedStepFiles(page.messages);
    const record: StepRecord = {
      seen: idOf(page.messages[page.messages.length - 1]),
      files: new Set([...(joined ? cached!.files : []), ...(files ?? [])]),
      recorded: !!files || (joined && cached!.recorded),
      done,
    };
    of.steps.set(session, record);
    return record;
  }

  /** The changed files no step changed; none when OpenCode's step data is unavailable. */
  private async findOutside(id: string, files: readonly string[], of: ChangesCache): Promise<Set<string>> {
    // Edit tools may report absolute paths; the diff's are relative to the folder.
    const reported = [...this.reportedEdits()].map(pathKey);
    let rest = files.filter((f) => !reported.some((r) => r === pathKey(f) || r.endsWith("/" + pathKey(f))));
    let recorded = false;
    try {
      const sessions = [
        { id, done: false },
        ...this.subagents.views().map((v) => ({ id: v.sessionID, done: v.status !== "running" })),
      ];
      for (const s of sessions) {
        if (!rest.length) break;
        const steps = await this.stepFilesOf(s.id, s.done, of);
        if (!steps) return new Set();
        recorded ||= steps.recorded;
        rest = rest.filter((f) => !steps.files.has(pathKey(f)));
      }
    } catch (e) {
      this.log.warn(`Reading the agent's steps failed: ${e instanceof Error ? e.message : String(e)}`);
      return new Set();
    }
    return new Set(recorded ? rest : []);
  }

  /** Files the agent reported editing (edit-tool metadata) in this session. */
  private reportedEdits(): Set<string> {
    const out = new Set<string>();
    for (const i of this.transcript.items) {
      if (i.kind === "tool") for (const f of i.detail.files) out.add(f.path);
      if (i.kind === "turn-summary") for (const f of i.files) out.add(f.path);
    }
    return out;
  }

  /**
   * Loads the agent's changes for the whole session from OpenCode's snapshots
   * (first user turn → last user turn, full-file patches). If the attribution is
   * not reliable, reports "unavailable" instead of guessing.
   */
  async refreshChanges(): Promise<void> {
    const id = this.current?.id;
    if (!id) return;
    const token = ++this.changesToken;
    const of = this.changesOf?.id === id ? this.changesOf : { id, first: null, steps: new Map() };
    this.changesOf = of;
    try {
      const { range, partial } = await this.changesRange(id, of);
      const diff = await this.client.sessionDiff(id, range);
      const paths = diff.map((d) => d.file);
      const outside = await this.findOutside(id, paths, of);
      if (this.current?.id !== id || token !== this.changesToken) return;
      this.outsideChanges = outside;
      this.changesPartial = partial;
      this.patches.clear();
      for (const d of diff) this.patches.set(d.file, { patch: d.patch, status: d.status });
      this.changesVersion++;
      const files = diff.map((d) => ({
        path: d.file,
        additions: d.additions,
        deletions: d.deletions,
        status: d.status,
      }));
      const reported = this.reportedEdits();
      if (files.length === 0 && reported.size > 0) {
        this.agentChanges = {
          status: "unavailable",
          reason: "OpenCode did not record snapshots for the agent's edits.",
        };
      } else {
        this.agentChanges = files.length ? { status: "ok", files } : { status: "none" };
      }
      this.sink.onStateChanged();
    } catch (e) {
      this.log.warn(`Session diff unavailable: ${e instanceof Error ? e.message : String(e)}`);
      if (this.current?.id !== id || token !== this.changesToken) return;
      this.agentChanges = {
        status: "unavailable",
        reason: "OpenCode could not provide the session's snapshot diff.",
      };
      this.sink.onStateChanged();
    }
  }

  /** Before/after contents of one agent-changed file, or null when they cannot be reconstructed reliably. */
  agentFileSides(path: string): FileSides | null {
    const p = this.patches.get(path);
    if (!p) return null;
    return reconstructSides(p.patch, p.status);
  }

  /** OpenCode's patch and status for one agent-changed file. */
  agentPatch(path: string): { patch: string; status: FileChange["status"] } | null {
    return this.patches.get(path) ?? null;
  }

  /**
   * What a rewind with code to before this prompt would revert: the files OpenCode's
   * snapshots recorded from its turn on, and the shell commands run since, which its
   * snapshots may only partly cover.
   */
  async rewindPreview(messageID: string): Promise<RewindPreview | null> {
    const id = this.current?.id;
    const items = this.transcript.items;
    const at = items.findIndex((i) => i.id === `user:${messageID}`);
    if (!id || at < 0) return null;
    const tools = items.slice(at).flatMap((i) =>
      i.kind === "tool"
        ? [
            {
              id: i.id,
              category: i.category,
              files: [...i.detail.files.map((f) => f.path), ...(i.detail.path ? [i.detail.path] : [])],
            },
          ]
        : [],
    );
    const users = this.userMessageIds();
    const last = users[users.length - 1];
    const why = (e: unknown) =>
      this.log.warn(`Rewind preview: ${e instanceof Error ? e.message : String(e)}`);
    // What revert undoes is what the agent's steps changed (their snapshot files); the
    // session diff also has what changed between them, which a rewind leaves alone.
    const [steps, diff] = await Promise.all([
      this.client
        .listMessages(id, MAX_REWIND_MESSAGES)
        .then((m) => stepFiles(m, messageID))
        .catch((e) => (why(e), null)),
      this.client
        .sessionDiff(id, { from: messageID, to: last && last !== messageID ? last : undefined })
        .then((d) => d.map((f) => ({ path: f.file, status: f.status })))
        .catch((e) => (why(e), null)),
    ]);
    return rewindPreview(tools, steps, diff);
  }

  /** The agent's changes in the open session, one patch per file (OpenCode's snapshot diff). */
  agentPatches(): Array<{ path: string; patch: string }> {
    return [...this.patches].map(([path, p]) => ({ path, patch: p.patch }));
  }

  /**
   * Text from the selected model, generated outside any session (OpenCode's stateless
   * generate call), so nothing is added to the conversation or its costs.
   */
  async generateText(prompt: string): Promise<string> {
    const model = this.modelRef();
    try {
      return await this.client.generateText(prompt, model);
    } catch (e) {
      // OpenCode generates in its default location, which it unloads when idle; just loaded
      // again it does not list the models of the signed-in account for a moment (seen live:
      // "Model not found" once, then the reply). A model it really lacks fails again.
      if (!(e instanceof OpenCodeHttpError && e.tag === "ModelNotFoundError")) throw e;
      await delay(this.timing.modelRetryMs);
      return this.client.generateText(prompt, model);
    }
  }

  /** Back-compat for v0.1 callers: agent-attributed files (empty when unavailable). */
  get changes(): FileChange[] {
    return this.agentChanges.status === "ok" ? this.agentChanges.files : [];
  }
}

function taskStatus(outcome: "succeeded" | "failed" | "interrupted"): TaskStatus {
  return outcome === "succeeded" ? "completed" : outcome === "failed" ? "failed" : "stopped";
}

/** Permission requests and questions, and their resolution: the events that need the user. */
function isInputRequest(ev: UiEvent): boolean {
  return (
    ev.type === "permission.requested" ||
    ev.type === "permission.resolved" ||
    ev.type === "form.requested" ||
    ev.type === "form.resolved"
  );
}

/** Failures a new sign-in or the provider's setup fixes, remembered for the Providers panel. */
const PROVIDER_KINDS = new Set<FriendlyError["kind"]>(["auth", "model-not-found", "provider-setup"]);

/** Events after which models, providers or connections may have changed (e.g. a sign-in). */
const CATALOG_EVENTS = new Set([
  "agent.updated",
  "integration.updated",
  "provider.updated",
  "model.updated",
  "models-dev.refreshed",
]);

/** `mcp.status.changed` for `directory` (the event carries the server's folder). */
function isMcpEvent(raw: unknown, directory: string | null): boolean {
  const e =
    raw && typeof raw === "object" ? (raw as { type?: unknown; location?: { directory?: unknown } }) : null;
  if (e?.type !== "mcp.status.changed" || !directory) return false;
  const at = e.location?.directory;
  return typeof at !== "string" || sameDirectory(at, directory);
}

/** A session deleted or archived (in Sidecar or another client): it leaves the strip. */
function isRemovalEvent(raw: unknown): boolean {
  const type = raw && typeof raw === "object" ? (raw as { type?: unknown }).type : null;
  return type === "session.deleted" || type === "session.archived";
}

export function isCatalogEvent(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const type = (raw as { type?: unknown }).type;
  return typeof type === "string" && CATALOG_EVENTS.has(type);
}

/** The inbox item of a `session.inbox.enqueued` event (user messages and synthetic notices alike). */
function enqueuedId(raw: unknown): string | null {
  const r = raw as { type?: unknown; data?: { inboxID?: unknown } } | null;
  return r?.type === "session.inbox.enqueued" && typeof r.data?.inboxID === "string" ? r.data.inboxID : null;
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** A stored message's id, or its place when it has none (as `messageEvents` names it). */
function messageId(m: unknown, index: number): string {
  const id = m && typeof m === "object" ? (m as { id?: unknown }).id : undefined;
  return typeof id === "string" && id ? id : `#${index}`;
}
