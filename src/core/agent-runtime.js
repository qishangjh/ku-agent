/* KU Agent Core · Agent Runtime, Tool Policy & Multi-Agent Collaboration
 * Deterministic, abort-safe execution state machine with timeout, retries, approval
 * gates, audit events and bounded multi-role collaboration. No cloud dependency.
 */

const STEP_STATUS = ["pending", "ready", "running", "succeeded", "failed", "denied", "timed_out", "skipped", "aborted"];
const RUN_STATUS = ["idle", "running", "succeeded", "failed", "aborted", "timed_out", "partial"];
const DEFAULT_WRITE_TOOLS = new Set(["create_note", "edit_note", "append_note", "move_note", "delete_note", "remember_fact", "forget_memory", "write_file"]);
const PROTECTED_PATH_RE = /(^|\/)(AGENTS\.md|GEMINI\.md|\.git(\/|$)|data\.json|cache\.json|history\.jsonl|sessions\.json|undo-stack\.json|\.obsidian(\/|$))/i;

function normalizeVaultPath(p) {
  return String(p ?? "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/{2,}/g, "/").trim();
}

function safeVaultPath(p, opts = {}) {
  const norm = normalizeVaultPath(p);
  if (!norm) return { ok: false, reason: "empty_path" };
  if (norm.split("/").includes("..")) return { ok: false, reason: "path_traversal" };
  if (PROTECTED_PATH_RE.test(norm)) return { ok: false, reason: "protected_path" };
  if (opts.mdOnly && !/\.md$/i.test(norm)) return { ok: false, reason: "not_markdown" };
  const configDir = normalizeVaultPath(opts.configDir || ".obsidian");
  if (configDir && (norm === configDir || norm.startsWith(configDir + "/"))) return { ok: false, reason: "config_dir" };
  return { ok: true, path: norm };
}

function globToRegex(glob) {
  const esc = String(glob ?? "").replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0001").replace(/\*/g, "[^/]*").replace(/\u0001/g, ".*").replace(/\?/g, "[^/]");
  try { return new RegExp("^" + esc + "$", "i"); } catch (_) { return null; }
}

class ToolPolicy {
  constructor(opts = {}) {
    this.denyTools = new Set(opts.denyTools || []);
    this.allowTools = opts.allowTools ? new Set(opts.allowTools) : null;
    this.denyPaths = (opts.denyPaths || []).map(globToRegex).filter(Boolean);
    this.writeTools = new Set(opts.writeTools || [...DEFAULT_WRITE_TOOLS]);
    this.autoApproveReads = opts.autoApproveReads !== false;
    this.maxArgsChars = opts.maxArgsChars ?? 20000;
  }
  check(call, ctx = {}) {
    const name = String(call?.name || call?.tool || "");
    if (!name) return { allowed: false, reason: "missing_tool_name" };
    if (this.denyTools.has(name)) return { allowed: false, reason: "tool_denied" };
    if (this.allowTools && !this.allowTools.has(name)) return { allowed: false, reason: "tool_not_allowlisted" };
    const args = call?.args || call?.arguments || {};
    let parsed = args;
    if (typeof args === "string") {
      if (args.length > this.maxArgsChars) return { allowed: false, reason: "args_too_large" };
      try { parsed = JSON.parse(args || "{}"); } catch (_) { return { allowed: false, reason: "invalid_args_json" }; }
    }
    const pathVal = typeof parsed.path === "string" ? parsed.path : (typeof parsed.file_path === "string" ? parsed.file_path : "");
    if (pathVal) {
      const checked = safeVaultPath(pathVal, { mdOnly: this.writeTools.has(name), configDir: ctx.configDir });
      if (!checked.ok) return { allowed: false, reason: checked.reason, path: pathVal };
      for (const re of this.denyPaths) if (re.test(checked.path)) return { allowed: false, reason: "path_denied_by_policy", path: checked.path };
    }
    if (typeof parsed.content === "string" && detectSecretInToolArgs(parsed.content)) {
      return { allowed: false, reason: "secret_in_content" };
    }
    if (this.writeTools.has(name)) {
      if (ctx.readOnly) return { allowed: false, reason: "read_only_mode" };
      const approved = ctx.autoApprove === true ? true : (ctx.approvalFn ? !!ctx.approvalFn(call, ctx) : false);
      return { allowed: true, requiresApproval: !approved, approved, reason: approved ? "approved" : "approval_required" };
    }
    return { allowed: true, requiresApproval: false, approved: true, reason: "read_or_safe_tool" };
  }
}

function detectSecretInToolArgs(text) {
  return /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[bapr]-[A-Za-z0-9-]{12,})\b|(?:(?:api[_-]?key|password|secret|token|密钥|密码)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{8,})/i.test(String(text ?? ""));
}

function validatePlan(plan) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const errors = [];
  const ids = new Set();
  for (const s of steps) {
    if (!s || !s.id) errors.push("step missing id");
    else if (ids.has(s.id)) errors.push(`duplicate step id: ${s.id}`);
    else ids.add(s.id);
  }
  for (const s of steps) {
    for (const dep of (s?.dependsOn || [])) {
      if (!ids.has(dep)) errors.push(`unknown dependency ${dep} in step ${s.id}`);
      if (dep === s.id) errors.push(`self dependency in step ${s.id}`);
    }
  }
  // Cycle detection (DFS).
  const graph = new Map(steps.map((s) => [s.id, s.dependsOn || []]));
  const visiting = new Set(), done = new Set();
  const visit = (id) => {
    if (visiting.has(id)) { errors.push(`cycle involving ${id}`); return; }
    if (done.has(id)) return;
    visiting.add(id);
    for (const dep of (graph.get(id) || [])) visit(dep);
    visiting.delete(id); done.add(id);
  };
  for (const id of ids) visit(id);
  return { ok: errors.length === 0, errors };
}

class TaskPlanner {
  constructor(opts = {}) { this.maxSteps = opts.maxSteps ?? 12; }
  plan(goal, opts = {}) {
    const text = String(goal ?? "").trim();
    const steps = [];
    const push = (title, tool, args = {}, dependsOn = []) => {
      if (steps.length < this.maxSteps) steps.push({ id: `s${steps.length + 1}`, title, tool, args, dependsOn, status: "pending" });
    };
    if (opts.customSteps && opts.customSteps.length) {
      for (const s of opts.customSteps.slice(0, this.maxSteps)) {
        push(s.title || s.id, s.tool || "think", s.args || {}, s.dependsOn || []);
      }
      return { goal: text, steps, validation: validatePlan({ steps }) };
    }
    const needsSearch = /检索|搜索|查找|查一下|资料|文档|search|find|lookup|相关/i.test(text);
    const needsMemory = /记忆|偏好|之前|历史|remember|memory/i.test(text);
    const needsWrite = /写入|创建|新建|修改|编辑|保存|整理|落盘|create|edit|write|save/i.test(text);
    const needsCode = /代码|实现|重构|测试|修复|code|refactor|bug|test/i.test(text);
    if (needsMemory) push("检索相关长期记忆", "search_memory", { query: text });
    if (needsSearch) push("检索知识库", "semantic_search", { query: text }, needsMemory ? ["s1"] : []);
    push("分析任务并生成方案", "think", { goal: text }, []);
    if (needsCode) push("制定实现与验证步骤", "plan_task", { goal: text }, [steps[steps.length - 1].id]);
    if (needsWrite) push("执行写入（需审批）", "edit_note", { path: opts.targetPath || "", content: "" }, [steps[steps.length - 1].id]);
    push("汇总结论与来源引用", "respond", { goal: text }, [steps[steps.length - 1].id]);
    return { goal: text, steps, validation: validatePlan({ steps }) };
  }
}

class AgentRuntimeCore {
  constructor(opts = {}) {
    this.policy = opts.policy || new ToolPolicy();
    this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.clock = opts.clock || (() => new Date());
  }
  createRun(plan, opts = {}) {
    const validation = validatePlan(plan);
    if (!validation.ok) throw new Error("invalid plan: " + validation.errors.join("; "));
    return {
      runId: opts.runId || `run_${this.clock().getTime().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      goal: plan.goal || "",
      status: "idle",
      startedAt: null, finishedAt: null,
      maxRetries: opts.maxRetries ?? 1,
      timeoutMs: opts.timeoutMs ?? 60000,
      stepTimeoutMs: opts.stepTimeoutMs ?? 20000,
      concurrency: Math.max(1, Math.min(4, opts.concurrency || 1)),
      steps: plan.steps.map((s) => ({ ...s, dependsOn: [...(s.dependsOn || [])], status: "pending", attempts: 0, output: null, error: null, durationMs: 0 })),
      events: [],
    };
  }
  async execute(plan, opts = {}) {
    const run = this.createRun(plan, opts);
    const emit = (event) => {
      const row = { at: this.clock().toISOString(), runId: run.runId, ...event };
      run.events.push(row);
      try { opts.onEvent?.(row); } catch (_) { /* audit sink must never break execution */ }
    };
    const external = opts.signal;
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (external) {
      if (external.aborted) ctrl.abort();
      else external.addEventListener?.("abort", onAbort);
    }
    const globalTimer = run.timeoutMs > 0 ? setTimeout(() => ctrl.abort(new Error("run_timeout")), run.timeoutMs) : null;
    run.status = "running"; run.startedAt = this.clock().toISOString();
    emit({ type: "run_started", steps: run.steps.length });
    const byId = new Map(run.steps.map((s) => [s.id, s]));
    const finished = new Set();
    let fatalReason = null;

    while (run.status === "running") {
      if (ctrl.signal.aborted) {
        fatalReason = String(ctrl.signal.reason?.message || ctrl.signal.reason || "aborted");
        break;
      }
      const ready = run.steps.filter((s) => s.status === "pending" && s.dependsOn.every((d) => finished.has(d)));
      if (!ready.length) break;
      const batch = ready.slice(0, run.concurrency);
      await Promise.all(batch.map(async (step) => {
        step.status = "running";
        emit({ type: "step_started", stepId: step.id, tool: step.tool });
        const stepCtrl = new AbortController();
        const onGlobal = () => stepCtrl.abort();
        ctrl.signal.addEventListener("abort", onGlobal);
        const stepTimer = run.stepTimeoutMs > 0 ? setTimeout(() => stepCtrl.abort(new Error("step_timeout")), run.stepTimeoutMs) : null;
        try {
          const perm = this.policy.check({ name: step.tool, args: step.args }, {
            ...(opts.policyContext || {}),
            approvalFn: opts.approvalFn,
            autoApprove: opts.autoApprove,
            readOnly: opts.readOnly,
          });
          if (!perm.allowed) {
            step.status = "denied"; step.error = perm.reason;
            emit({ type: "step_denied", stepId: step.id, reason: perm.reason });
            fatalReason = `step ${step.id} denied: ${perm.reason}`;
            ctrl.abort();
            return;
          }
          if (perm.requiresApproval && !perm.approved) {
            step.status = "denied"; step.error = "approval_required";
            emit({ type: "step_denied", stepId: step.id, reason: "approval_required" });
            fatalReason = `step ${step.id} requires approval`;
            ctrl.abort();
            return;
          }
          const exec = opts.executor || (async (s) => ({ ok: true, result: `executed:${s.tool}` }));
          let lastErr = null;
          for (let attempt = 0; attempt <= run.maxRetries; attempt++) {
            if (stepCtrl.signal.aborted) break;
            step.attempts++;
            const t0 = this.clock().getTime();
            try {
              const res = await abortable(exec(step, { signal: stepCtrl.signal, attempt, run, context: opts.context || {} }), stepCtrl.signal);
              step.output = res;
              step.status = "succeeded";
              step.durationMs = this.clock().getTime() - t0;
              emit({ type: "step_succeeded", stepId: step.id, attempts: step.attempts, durationMs: step.durationMs });
              lastErr = null;
              break;
            } catch (e) {
              lastErr = e;
              step.durationMs = this.clock().getTime() - t0;
              if (stepCtrl.signal.aborted || attempt === run.maxRetries || !isTransientStepError(e)) break;
              emit({ type: "step_retry", stepId: step.id, attempt: attempt + 1, reason: errorText(e) });
              await this.sleep(Math.min(2000, 150 * Math.pow(2, attempt)));
            }
          }
          if (lastErr) {
            step.status = stepCtrl.signal.aborted ? "timed_out" : "failed";
            step.error = errorText(lastErr);
            emit({ type: "step_failed", stepId: step.id, reason: step.error });
            fatalReason = `step ${step.id} failed: ${step.error}`;
            ctrl.abort();
          }
        } finally {
          if (stepTimer) clearTimeout(stepTimer);
          ctrl.signal.removeEventListener("abort", onGlobal);
          finished.add(step.id);
        }
      }));
      if (run.steps.every((s) => s.status !== "pending" && s.status !== "running")) break;
    }
    if (globalTimer) clearTimeout(globalTimer);
    if (external) external.removeEventListener?.("abort", onAbort);
    for (const s of run.steps) if (s.status === "pending") { s.status = "skipped"; emit({ type: "step_skipped", stepId: s.id }); }
    if (external?.aborted && !fatalReason) fatalReason = "caller_aborted";
    else if (ctrl.signal.aborted && /run_timeout/.test(String(ctrl.signal.reason?.message || ctrl.signal.reason || ""))) fatalReason = "run_timeout";
    const succeeded = run.steps.filter((s) => s.status === "succeeded").length;
    run.status = ctrl.signal.aborted ? (fatalReason === "run_timeout" ? "timed_out" : "aborted")
      : (succeeded === run.steps.length ? "succeeded" : (succeeded > 0 ? "partial" : "failed"));
    run.finishedAt = this.clock().toISOString();
    run.error = fatalReason;
    emit({ type: "run_finished", status: run.status, succeeded, total: run.steps.length, error: fatalReason });
    return run;
  }
}

// Never let a non-cooperative executor hang the whole run after abort/timeout.
function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const e = new Error("aborted");
      e.name = "AbortError";
      reject(e);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

function isTransientStepError(err) {
  if (!err) return false;
  if (err.name === "AbortError") return false;
  const status = Number(err.status || 0);
  return status === 429 || status >= 500 || /timeout|ECONN|ETIMEDOUT|rate limit|temporarily/i.test(String(err.message || ""));
}
function errorText(err) { return String(err?.message || err || "unknown error").slice(0, 300); }

class MultiAgentOrchestrator {
  constructor(opts = {}) {
    this.planner = opts.planner || new TaskPlanner({ maxSteps: opts.maxSteps || 12 });
    this.roles = opts.roles || ["planner", "researcher", "writer", "critic"];
    this.maxRounds = opts.maxRounds ?? 3;
    this.runRole = opts.runRole; // async (role, {goal, blackboard, round, signal}) => result
  }
  async run(goal, opts = {}) {
    const blackboard = { goal: String(goal ?? ""), plan: null, findings: [], artifacts: [], reviews: [], errors: [] };
    const emit = opts.onEvent || (() => {});
    const plan = this.planner.plan(goal, opts);
    blackboard.plan = plan;
    emit({ type: "plan_created", steps: plan.steps.length });
    const roles = this.roles.filter((r) => (opts.roles || this.roles).includes(r));
    for (let round = 1; round <= this.maxRounds; round++) {
      if (opts.signal?.aborted) break;
      for (const role of roles) {
        if (opts.signal?.aborted) break;
        try {
          const fn = this.runRole || defaultRoleHandler;
          const result = await fn(role, { goal: blackboard.goal, blackboard, round, signal: opts.signal });
          if (!result) continue;
          if (role === "researcher") blackboard.findings.push({ round, ...result });
          else if (role === "writer") blackboard.artifacts.push({ round, ...result });
          else if (role === "critic") blackboard.reviews.push({ round, ...result });
          emit({ type: "role_completed", role, round });
        } catch (e) {
          blackboard.errors.push({ role, round, error: errorText(e) });
          emit({ type: "role_failed", role, round, error: errorText(e) });
        }
      }
      const verdict = blackboard.reviews[blackboard.reviews.length - 1];
      if (verdict && verdict.approved === true) break;
    }
    return {
      ok: blackboard.errors.length === 0,
      status: opts.signal?.aborted ? "aborted" : (blackboard.errors.length ? "partial" : "succeeded"),
      blackboard,
    };
  }
}

async function defaultRoleHandler(role, ctx) {
  if (role === "planner") return { steps: ctx.blackboard.plan.steps.length };
  if (role === "researcher") return { findings: [...(ctx.blackboard.plan.steps || []).map((s) => s.title)] };
  if (role === "writer") return { content: `草稿：${ctx.goal}（基于 ${ctx.blackboard.findings.length} 条发现）` };
  if (role === "critic") return { approved: true, notes: "默认本地评审通过" };
  return { role };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    STEP_STATUS, RUN_STATUS, DEFAULT_WRITE_TOOLS, normalizeVaultPath, safeVaultPath,
    ToolPolicy, TaskPlanner, AgentRuntimeCore, MultiAgentOrchestrator,
    validatePlan, detectSecretInToolArgs,
  };
}
