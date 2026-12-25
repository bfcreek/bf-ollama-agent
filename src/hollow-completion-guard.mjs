/**
 * Stop-hook guard against hollow completions: the model claims "done" on an
 * implementation goal without ever calling a mutating tool.
 *
 * Same idea as Copilot's createCompletionGuard, for the plain LLM path
 * (Ollama / OpenAI / Anthropic). Bounded by AgentLoop.maxStopHookLoops.
 */

import { changedFilesFromSteps } from "./session-store.mjs";

/** Goals that normally need workspace changes or shell work. */
export const IMPLEMENTATION_GOAL =
  /\b(fix|implement|add|edit|refactor|create|write|delete|update|rename|migrate|build|patch)\b/i;

/** Approval-gated builtins that change the workspace or run shell. */
export const MUTATING_TOOL_NAMES = new Set(["write_file", "edit_file", "run_command"]);

/** Spec / skill markdown that is not an implementation deliverable. */
const SPEC_MARKDOWN_RE = /\.md$/i;

/**
 * @param {Array<{kind?: string, toolCalls?: Array<{name?: string, ok?: boolean}>}>} [steps]
 * @returns {boolean}
 */
export function hasMutatingToolUse(steps) {
  for (const step of steps ?? []) {
    if (step?.kind !== "tool-calls") continue;
    for (const tc of step.toolCalls ?? []) {
      const name = tc?.name ?? tc?.function?.name ?? "";
      if (MUTATING_TOOL_NAMES.has(name) && tc?.ok !== false) return true;
    }
  }
  return false;
}

/**
 * True when the user asked to author a skill, README, or other markdown spec.
 * "Implement the game described in game.md" names a source file, not a write.
 *
 * @param {string} [goal]
 * @returns {boolean}
 */
export function goalAsksForSkillOrDoc(goal) {
  const text = String(goal ?? "");
  if (/\b(?:skill\.md|skill file|readme(?:\.md)?)\b/i.test(text)) return true;
  if (/\b(?:write|update|edit|rewrite|create)\b[\s\S]{0,50}\b(?:docs?|documentation|spec(?:ification)?|[\w./-]+\.md)\b/i.test(text)) {
    return true;
  }
  return /\b(?:the|a|this)\s+doc(?:ument)?\b/i.test(text);
}

/**
 * Implementation goals need a real program change. A SKILL.md / README write
 * alone does not count unless the goal asked for that document.
 *
 * @param {Array<object>} [steps]
 * @param {string} [goal]
 * @returns {boolean}
 */
export function hasImplementationMutation(steps, goal) {
  if (!hasMutatingToolUse(steps)) return false;
  if (goalAsksForSkillOrDoc(goal)) return true;

  for (const step of steps ?? []) {
    if (step?.kind !== "tool-calls") continue;
    for (const tc of step.toolCalls ?? []) {
      const name = tc?.name ?? tc?.function?.name ?? "";
      if (name === "run_command" && tc?.ok !== false) return true;
    }
  }

  const written = changedFilesFromSteps(steps ?? []);
  // Older tests record write_file without a path; keep treating that as a mutation.
  if (written.length === 0) return true;
  return written.some((file) => !SPEC_MARKDOWN_RE.test(String(file).replace(/\\/g, "/")));
}

/**
 * Explicit escape hatch when the model clarifies the goal was Q&A only.
 * @param {string} text
 * @returns {boolean}
 */
export function claimsQaOnly(text) {
  return /\b(q\s*&\s*a|question(?:s)? only|no workspace changes|read[- ]only|truly q&a)\b/i.test(
    String(text ?? ""),
  );
}

/**
 * @param {object} ctx
 * @param {string} [ctx.goal]
 * @param {string} [ctx.text]
 * @param {Array<object>} [ctx.steps]
 * @param {number} [ctx.loopCount]
 * @param {{ maxLoops?: number }} [options]
 * @returns {{ followupMessage?: string }}
 */
export function guardHollowCompletion({ goal, text, steps, loopCount } = {}, { maxLoops = 2 } = {}) {
  if ((loopCount ?? 0) >= maxLoops) return {};
  if (!IMPLEMENTATION_GOAL.test(String(goal ?? ""))) return {};
  if (hasImplementationMutation(steps, goal)) return {};
  if (claimsQaOnly(text)) return {};

  const specOnly = hasMutatingToolUse(steps);
  return {
    followupMessage: specOnly
      ? "This looks like implementation work, but the only files written were markdown specs such as SKILL.md. " +
        "Create or edit the program files the task needs, then verify before declaring done. " +
        "Do not substitute a skill definition or plan document for the implementation. " +
        "Do not ask the user to restate the task or to choose a file — the request above is the task." +
        (text ? `\n\nYour previous claim was:\n${String(text).slice(0, 800)}` : "")
      : "This looks like implementation work, but no mutating tools (write_file, edit_file, or run_command) ran. " +
        "Use those tools to make the changes, then verify before declaring done. " +
        "Do not ask the user to restate the task or to choose a file — the request above is the task. " +
        "If the goal is truly Q&A with no workspace changes, say so explicitly and answer." +
        (text ? `\n\nYour previous claim was:\n${String(text).slice(0, 800)}` : ""),
  };
}

/**
 * Default stop hook that challenges hollow "done" on create/implement goals.
 * Compose with a user hook: run guard first, then user hook if guard passes.
 *
 * @param {object} [options]
 * @param {import("./agent-loop.mjs").AgentHooks["stop"]} [options.inner]
 * @param {number} [options.maxLoops]
 * @returns {import("./agent-loop.mjs").AgentHooks["stop"]}
 */
export function createHollowCompletionGuard({ inner, maxLoops = 2 } = {}) {
  return async (ctx) => {
    const decision = guardHollowCompletion(ctx, { maxLoops });
    if (decision?.followupMessage) return decision;
    if (typeof inner === "function") return inner(ctx);
    return {};
  };
}

/**
 * Attach the hollow-completion stop hook when enabled.
 * @param {import("./agent-loop.mjs").AgentHooks} [hooks]
 * @param {boolean} [enabled]
 * @returns {import("./agent-loop.mjs").AgentHooks}
 */
export function withHollowCompletionGuard(hooks = {}, enabled = true) {
  if (!enabled) return { ...hooks };
  return {
    ...hooks,
    stop: createHollowCompletionGuard({ inner: hooks.stop }),
  };
}
