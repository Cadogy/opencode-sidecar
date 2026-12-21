// Local task budget guard. It only measures what OpenCode actually reports
// (session cost from usage events, completed agent steps) and never invents
// provider quotas. A "task" is one OpenCode execution: from the prompt that
// starts the agent until it goes idle. It stops before the step that would cross the
// cost limit (judged by the task's average step cost), not after it.

import type { BudgetLevel, BudgetLimits, BudgetView } from "../shared/model";

export interface BudgetSettings {
  presets: Record<Exclude<BudgetLevel, "off">, BudgetLimits>;
  /** Fraction of the limit at which to warn, e.g. 0.8. */
  warnAt: number;
}

export const DEFAULT_BUDGETS: BudgetSettings["presets"] = {
  small: { maxCost: 0.1, maxSteps: 20 },
  medium: { maxCost: 0.3, maxSteps: 50 },
  large: { maxCost: 1.0, maxSteps: 120 },
  custom: { maxCost: 0.5, maxSteps: 80 },
};

export const BUDGET_LEVELS: BudgetLevel[] = ["off", "small", "medium", "large", "custom"];

/** `projected`: the limit is not reached yet, but one more step like the average would cross it. */
export type BudgetSignal =
  | { kind: "none" }
  | { kind: "warning" }
  | { kind: "exceeded"; metric: "cost" | "steps"; projected?: boolean };

export function nextLevel(level: BudgetLevel): BudgetLevel {
  if (level === "small") return "medium";
  if (level === "medium") return "large";
  return level;
}

export class BudgetTracker {
  level: BudgetLevel = "off";
  private costBase: number | null = null;
  private cost: number | null = null;
  private steps = 0;
  private allowance = 1;
  private carry = false;
  private warned = false;
  private exceeded = false;
  /** What the open session's subagents cost in all, now and when the task started. */
  private subagents = 0;
  private subagentsBase = 0;
  /** The agent is writing a step. */
  private stepOpen = false;
  /** The last step ended the run: no step follows that a limit could stop. */
  private final = false;
  /** The run is over but its subagents still work; their report starts the task's next run. */
  private waiting = false;
  active = false;

  constructor(private settings: () => BudgetSettings) {}

  limits(): BudgetLimits {
    if (this.level === "off") return { maxCost: null, maxSteps: null };
    return this.settings().presets[this.level];
  }

  setLevel(level: BudgetLevel): void {
    this.level = level;
    // Re-evaluate against the new limits from scratch; an already-stopped task stays stopped.
    this.warned = false;
  }

  /** Called when an execution starts. `sessionCost` is the session's cost so far, if known. */
  startTask(sessionCost: number | null, subagentCost = 0): void {
    const woken = this.waiting && this.active;
    this.active = true;
    this.waiting = false;
    this.stepOpen = false;
    this.final = false;
    // A subagent's report woke the agent: still the same task, and still stopped if it was.
    if (woken && !this.carry) return;
    if (this.carry) {
      // "Continue once" / "Increase budget": keep counting the same task.
      this.carry = false;
      this.exceeded = false;
      return;
    }
    this.costBase = sessionCost;
    this.cost = sessionCost;
    this.subagents = this.subagentsBase = subagentCost;
    this.steps = 0;
    this.allowance = 1;
    this.warned = false;
    this.exceeded = false;
  }

  endTask(): void {
    this.active = false;
    this.waiting = false;
  }

  /** The run ended while its subagents still work: their cost keeps counting toward the task. */
  waitForSubagents(): void {
    if (this.active) this.waiting = true;
  }

  /** Forgets everything (new or switched session). */
  reset(): void {
    this.active = false;
    this.waiting = false;
    this.stepOpen = false;
    this.final = false;
    this.costBase = null;
    this.cost = null;
    this.subagents = this.subagentsBase = 0;
    this.steps = 0;
    this.allowance = 1;
    this.carry = false;
    this.warned = false;
    this.exceeded = false;
  }

  /** A step starts: a limit the last step reached counts now, even if that one looked final. */
  stepStarted(): BudgetSignal {
    this.final = false;
    const signal = this.evaluate();
    this.stepOpen = true;
    return signal;
  }

  /** `final`: the step ended the run, so there is nothing left to warn about or stop. */
  recordStep(final = false): BudgetSignal {
    if (!this.active) return { kind: "none" };
    this.steps++;
    this.stepOpen = false;
    this.final = final;
    return this.evaluate();
  }

  /** Steps that ended while the event stream was down. */
  addMissedSteps(n: number): void {
    if (this.active) this.steps += n;
  }

  /** Session cost reported by OpenCode (cumulative, USD). */
  recordCost(sessionCost: number): BudgetSignal {
    if (this.costBase === null) this.costBase = this.cost ?? 0;
    this.cost = sessionCost;
    return this.evaluate();
  }

  /**
   * What the open session's subagents cost in all: OpenCode's session cost leaves it out.
   * It counts at once, also after the agent's own last step, since they are still working.
   */
  recordSubagentCost(total: number): BudgetSignal {
    this.subagents = total;
    return this.evaluate(true);
  }

  /** The open session's own cost since the task started. */
  private ownCost(): number | null {
    if (this.cost === null || this.costBase === null) return null;
    return Math.max(0, this.cost - this.costBase);
  }

  /** The task's cost, its subagents' included. */
  taskCost(): number | null {
    const own = this.ownCost();
    const subagents = Math.max(0, this.subagents - this.subagentsBase);
    return own === null && subagents === 0 ? null : (own ?? 0) + subagents;
  }

  /**
   * Grants one more budget-sized allowance for the current task (explicit user override).
   * Returns how to take it back when the task could not be continued.
   */
  continueOnce(): () => void {
    const undo = this.undo();
    this.allowance += 1;
    this.carry = true;
    this.exceeded = false;
    this.warned = false;
    return undo;
  }

  private undo(): () => void {
    const { level, allowance, carry, exceeded, warned } = this;
    return () => void Object.assign(this, { level, allowance, carry, exceeded, warned });
  }

  /** The task goes on in a new run (OpenCode ended this one at its step cap): keep counting. */
  carryOn(on = true): void {
    this.carry = on;
  }

  /** The user raised the budget level; the current task continues under the new limits. */
  increaseTo(level: BudgetLevel): () => void {
    const undo = this.undo();
    this.level = level;
    this.carry = true;
    this.exceeded = false;
    this.warned = false;
    return undo;
  }

  private fraction(): { value: number; metric: "cost" | "steps" } | null {
    const l = this.limits();
    let best: { value: number; metric: "cost" | "steps" } | null = null;
    const cost = this.taskCost();
    if (l.maxCost !== null && l.maxCost > 0 && cost !== null) {
      best = { value: cost / (l.maxCost * this.allowance), metric: "cost" };
    }
    if (l.maxSteps !== null && l.maxSteps > 0) {
      const v = this.steps / (l.maxSteps * this.allowance);
      if (!best || v > best.value) best = { value: v, metric: "steps" };
    }
    return best;
  }

  /**
   * The task's cost after one more step at the agent's average step cost, as a share of the
   * cost limit; null without a cost limit, a reported cost or a finished step.
   */
  private projectedCost(): number | null {
    const l = this.limits();
    const cost = this.taskCost();
    if (l.maxCost === null || l.maxCost <= 0 || cost === null || cost <= 0 || this.steps === 0) return null;
    return (cost + (this.ownCost() ?? 0) / this.steps) / (l.maxCost * this.allowance);
  }

  /** True when the task may not take another step, whether or not that was signalled. */
  limitReached(): boolean {
    return this.exceeded || (this.fraction()?.value ?? 0) >= 1 || (this.projectedCost() ?? 0) > 1;
  }

  /** `afterFinal`: judge the task although the agent's last step ended its run. */
  evaluate(afterFinal = false): BudgetSignal {
    if (this.level === "off" || this.exceeded || !this.active) return { kind: "none" };
    if (this.final && !afterFinal) return { kind: "none" };
    const f = this.fraction();
    if (!f) return { kind: "none" };
    if (f.value >= 1) {
      this.exceeded = true;
      return { kind: "exceeded", metric: f.metric };
    }
    // Stop at the step boundary rather than let the next step go over the limit.
    const projected = this.stepOpen || this.final ? null : this.projectedCost();
    if (projected !== null && projected > 1) {
      this.exceeded = true;
      return { kind: "exceeded", metric: "cost", projected: true };
    }
    if (f.value >= this.settings().warnAt && !this.warned) {
      this.warned = true;
      return { kind: "warning" };
    }
    return { kind: "none" };
  }

  isExceeded(): boolean {
    return this.exceeded;
  }

  view(): BudgetView {
    const f = this.level === "off" ? null : this.fraction();
    return {
      level: this.level,
      limits: this.limits(),
      taskCost: this.taskCost(),
      taskSteps: this.steps,
      active: this.active,
      state: this.exceeded ? "exceeded" : f && f.value >= this.settings().warnAt ? "warning" : "ok",
      allowance: this.allowance,
    };
  }
}
