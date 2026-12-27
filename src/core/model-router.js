/* KU Agent Core · Multi-Model Routing, Cost Accounting, Retry & Failover
 * Unified OpenAI-compatible adapter (DeepSeek Flash/Pro, Qwen, custom endpoints).
 * Keys are NEVER embedded: resolved at call time from profile or injected env.
 */

const MODEL_PRESETS = {
  "deepseek-flash": { provider: "deepseek", tier: "fast", maxInput: 65536, costIn: 0.28, costOut: 0.42 },
  "deepseek-v4-pro": { provider: "deepseek", tier: "pro", maxInput: 131072, costIn: 0.55, costOut: 2.19 },
  "deepseek-chat": { provider: "deepseek", tier: "fast", maxInput: 65536, costIn: 0.27, costOut: 1.10 },
  "qwen-plus": { provider: "qwen", tier: "balanced", maxInput: 131072, costIn: 0.11, costOut: 0.28 },
  "qwen-max": { provider: "qwen", tier: "pro", maxInput: 32768, costIn: 0.40, costOut: 1.20 },
  "qwen3-coder-plus": { provider: "qwen", tier: "pro", maxInput: 131072, costIn: 0.50, costOut: 2.00 },
  "gpt-4o-mini": { provider: "openai-compatible", tier: "fast", maxInput: 128000, costIn: 0.15, costOut: 0.60 },
};
const DEFAULT_PRICES = { input: 0.30, output: 1.00 }; // USD / 1M tokens, conservative fallback

function estimateComplexity(input, opts = {}) {
  const messages = Array.isArray(input) ? input : (Array.isArray(input?.messages) ? input.messages : [{ role: "user", content: String(input?.task ?? input ?? "") }]);
  const text = messages.map((m) => (typeof m === "string" ? m : String(m?.content ?? ""))).join("\n");
  const chars = text.length;
  const cues = {
    plan: /\b(plan|architect|design|refactor|migrate)\b|架构|重构|方案|规划|实现|开发|迁移/i,
    code: /```|function |class |import |npm |python |测试|bug|报错|修复/i,
    multiStep: /\b(step|phase|stage|multi|agent|workflow)\b|阶段|步骤|多智能体/i,
    reasoning: /\b(why|analyze|compare|prove|tradeoff)\b|为什么|分析|对比|权衡|推导/i,
  };
  let score = Math.min(0.45, chars / 4000 * 0.45);
  const reasons = [];
  if (messages.length > 6) { score += 0.15; reasons.push("long_conversation"); }
  for (const [k, re] of Object.entries(cues)) {
    if (re.test(text)) { score += 0.12; reasons.push(k); }
  }
  if (reasons.length >= 3) { score += 0.15; reasons.push("multi_intent"); }
  if (opts.forceTier && ["low", "medium", "high"].includes(opts.forceTier)) {
    return { tier: opts.forceTier, score, reasons: [...reasons, "forced"] };
  }
  const tier = score >= 0.50 ? "high" : (score >= 0.25 ? "medium" : "low");
  return { tier, score: Math.round(score * 100) / 100, reasons };
}

function tierRank(tier) { return tier === "high" ? 2 : (tier === "medium" ? 1 : 0); }

function estimateCost(model, usage, prices = {}) {
  const preset = MODEL_PRESETS[model] || {};
  const rate = { ...DEFAULT_PRICES, input: preset.costIn ?? DEFAULT_PRICES.input, output: preset.costOut ?? DEFAULT_PRICES.output, ...prices };
  const input = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0);
  const output = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0);
  return {
    inputTokens: input, outputTokens: output, totalTokens: input + output,
    costUsd: Math.round(((input * rate.input + output * rate.output) / 1e6) * 1e6) / 1e6,
  };
}

function ruleMatches(rule, ctx) {
  const when = rule?.when || {};
  const text = String(ctx.taskText || "");
  if (when.contains && !when.contains.some((k) => text.toLowerCase().includes(String(k).toLowerCase()))) return false;
  if (when.notContains && when.notContains.some((k) => text.toLowerCase().includes(String(k).toLowerCase()))) return false;
  if (when.regex) {
    try { if (!new RegExp(when.regex, "i").test(text)) return false; } catch (_) { return false; }
  }
  if (when.tier && tierRank(ctx.complexity.tier) < tierRank(when.tier)) return false;
  if (when.providerId && ctx.profile?.providerId !== when.providerId) return false;
  if (when.model && ctx.profile?.model !== when.model) return false;
  if (when.maxChars && text.length > when.maxChars) return false;
  return true;
}

class ModelRouter {
  constructor(opts = {}) {
    this.profiles = Array.isArray(opts.profiles) ? opts.profiles : [];
    this.rules = Array.isArray(opts.rules) ? opts.rules.slice().sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0)) : [];
    this.fallbackChain = Array.isArray(opts.fallbackChain) ? opts.fallbackChain : [];
    this.prices = opts.prices || {};
    this.usageLog = [];
    this.clock = opts.clock || (() => new Date());
    this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = opts.timeoutMs ?? 30000;
    this.retries = opts.retries ?? 2;
  }
  profileById(id) { return this.profiles.find((p) => p.id === id) || null; }
  candidatesForTier(tier) {
    // Only profiles with a known preset tier participate in automatic complexity routing;
    // custom/unknown model IDs stay under explicit active-profile or rule control.
    const order = tier === "low" ? ["fast", "balanced", "pro"] : (tier === "medium" ? ["balanced", "fast", "pro"] : ["pro", "balanced", "fast"]);
    return order.map((t) => this.profiles.find((p) => MODEL_PRESETS[p.model]?.tier === t))
      .filter(Boolean);
  }
  route(task, opts = {}) {
    const messages = Array.isArray(task) ? task : (Array.isArray(task?.messages) ? task.messages : [{ role: "user", content: String(task?.task ?? task ?? "") }]);
    const taskText = messages.map((m) => (typeof m === "string" ? m : String(m?.content ?? ""))).join("\n");
    const complexity = estimateComplexity(messages, opts);
    const active = this.profileById(opts.activeProfileId) || this.profiles[0] || null;
    const ctx = { taskText, complexity, profile: active, opts };
    for (const rule of this.rules) {
      if (ruleMatches(rule, ctx)) {
        const target = this.profileById(rule.target?.profileId) || (rule.target?.model
          ? { ...(active || {}), ...rule.target, id: rule.target.profileId || `rule:${rule.id}`, name: rule.name || rule.id }
          : null);
        if (target) return { profile: target, ruleId: rule.id, reason: `custom_rule:${rule.id}`, complexity, estimatedCost: estimateCost(target.model, { prompt_tokens: taskText.length, completion_tokens: 512 }, this.prices) };
      }
    }
    if (opts.pinActive && active) {
      return { profile: active, ruleId: null, reason: "pinned_active_profile", complexity, estimatedCost: estimateCost(active.model, { prompt_tokens: taskText.length, completion_tokens: 512 }, this.prices) };
    }
    const byTier = this.candidatesForTier(complexity.tier);
    if (!byTier.length) {
      if (!active) return { profile: null, ruleId: null, reason: "no_profile_configured", complexity, estimatedCost: null };
      return { profile: active, ruleId: null, reason: "custom_models:active_profile", complexity, estimatedCost: estimateCost(active.model, { prompt_tokens: taskText.length, completion_tokens: 512 }, this.prices) };
    }
    const chosen = byTier[0] || active;
    return { profile: chosen, ruleId: null, reason: `complexity:${complexity.tier}`, complexity, estimatedCost: estimateCost(chosen.model, { prompt_tokens: taskText.length, completion_tokens: 512 }, this.prices) };
  }
  failureChain(failedProfile) {
    const ids = this.fallbackChain.length ? this.fallbackChain
      : (failedProfile?.model?.includes("pro") ? ["deepseek-flash", "qwen-plus"] : ["qwen-plus", "deepseek-flash"]);
    const out = [];
    for (const ref of ids) {
      const p = this.profileById(ref) || this.profiles.find((x) => x.model === ref || x.providerId === ref);
      if (p && p.id !== failedProfile?.id && !out.some((x) => x.id === p.id)) out.push(p);
    }
    // Custom model IDs: degrade to other configured profiles in declaration order.
    if (!out.length) for (const p of this.profiles) if (p.id !== failedProfile?.id && !out.some((x) => x.id === p.id)) out.push(p);
    return out;
  }
  async withRetry(fn, opts = {}) {
    const attempts = Math.max(1, Number(opts.retries ?? this.retries) + 1);
    const baseMs = Math.max(10, Number(opts.baseDelayMs) || 300);
    const timeoutMs = Number(opts.timeoutMs ?? this.timeoutMs);
    let lastError = null;
    for (let i = 0; i < attempts; i++) {
      if (opts.signal?.aborted) { const e = new Error("aborted"); e.name = "AbortError"; throw e; }
      const ctrl = new AbortController();
      const onParentAbort = () => ctrl.abort();
      opts.signal?.addEventListener?.("abort", onParentAbort);
      const timer = timeoutMs > 0 ? setTimeout(() => ctrl.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs) : null;
      try {
        return await fn({ signal: ctrl.signal, attempt: i + 1 });
      } catch (err) {
        lastError = err;
        const retryable = opts.isRetryable ? opts.isRetryable(err) : isModelErrorRetryable(err);
        if (!retryable || i === attempts - 1 || opts.signal?.aborted) break;
        const jitter = Math.floor(Math.random() * 120);
        await this.sleep(Math.min(8000, baseMs * Math.pow(2, i)) + jitter);
      } finally {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener?.("abort", onParentAbort);
      }
    }
    throw lastError;
  }
  recordUsage(profile, usage, meta = {}) {
    const est = estimateCost(profile?.model || "", usage, this.prices);
    const row = { at: this.clock().toISOString(), profileId: profile?.id || "", model: profile?.model || "", ...est, ...meta };
    this.usageLog.push(row);
    if (this.usageLog.length > 2000) this.usageLog.shift();
    return row;
  }
  usageReport() {
    const byModel = {};
    for (const r of this.usageLog) {
      const x = byModel[r.model] || (byModel[r.model] = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 });
      x.calls++; x.inputTokens += r.inputTokens; x.outputTokens += r.outputTokens; x.costUsd += r.costUsd;
    }
    return {
      calls: this.usageLog.length,
      totalTokens: this.usageLog.reduce((a, r) => a + r.totalTokens, 0),
      totalCostUsd: Math.round(this.usageLog.reduce((a, r) => a + r.costUsd, 0) * 1e6) / 1e6,
      byModel,
    };
  }
  resolveApiKey(profile, env = {}) {
    const envKey = profile?.apiKeyEnv ? env[profile.apiKeyEnv] : "";
    return String(profile?.apiKey || envKey || "").trim();
  }
}

function isModelErrorRetryable(err) {
  if (!err) return false;
  if (err.name === "AbortError" || /aborted|timeout/i.test(String(err.message || ""))) return false;
  const status = Number(err.status ?? err.statusCode ?? 0);
  if (status === 429 || status >= 500 || status === 0) return true;
  return /network|ECONN|ETIMEDOUT|socket|fetch failed|rate limit/i.test(String(err.message || ""));
}

class OpenAICompatibleClient {
  constructor(router, opts = {}) {
    this.router = router;
    this.fetchFn = opts.fetch || (typeof fetch === "function" ? fetch : null);
    this.env = opts.env || {};
  }
  endpoint(profile, suffix) {
    const base = String(profile?.baseUrl || "").replace(/\/+$/, "");
    return base.endsWith("/v1") ? base + suffix : base + "/v1" + suffix;
  }
  async chat(task, opts = {}) {
    if (!this.fetchFn) throw new Error("no fetch transport available");
    const route = this.router.route(task, opts);
    const chain = [route.profile, ...(opts.noFallback ? [] : this.router.failureChain(route.profile))].filter(Boolean);
    const messages = Array.isArray(task) ? task : (Array.isArray(task?.messages) ? task.messages : [{ role: "user", content: String(task?.task ?? task ?? "") }]);
    let lastError = null;
    for (const profile of chain) {
      const apiKey = this.router.resolveApiKey(profile, this.env);
      const headers = { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
      const body = { model: profile.model, messages, temperature: profile.temperature ?? 0.7, ...(opts.body || {}) };
      try {
        return await this.router.withRetry(async ({ signal }) => {
          const res = await this.fetchFn(this.endpoint(profile, "/chat/completions"), { method: "POST", headers, body: JSON.stringify(body), signal });
          if (!res.ok) {
            const e = new Error(`HTTP ${res.status}`);
            e.status = res.status;
            throw e;
          }
          const json = await res.json();
          const usage = this.router.recordUsage(profile, json.usage || {}, { route: route.reason });
          return { profile, route, content: json.choices?.[0]?.message?.content ?? "", raw: json, usage };
        }, { signal: opts.signal, timeoutMs: opts.timeoutMs });
      } catch (e) {
        lastError = e;
        if (opts.signal?.aborted || !isModelErrorRetryable(e)) break;
      }
    }
    throw lastError || new Error("no model available");
  }
  async embed(texts, profile, opts = {}) {
    if (!this.fetchFn) throw new Error("no fetch transport available");
    const p = profile || this.router.profiles[0];
    if (!p) throw new Error("no profile configured");
    const apiKey = this.router.resolveApiKey(p, this.env);
    return this.router.withRetry(async ({ signal }) => {
      const res = await this.fetchFn(this.endpoint(p, "/embeddings"), {
        method: "POST",
        headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model: p.embeddingModel || "text-embedding-3-small", input: texts }),
        signal,
      });
      if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.status = res.status; throw e; }
      const json = await res.json();
      return (json.data || []).map((d) => d.embedding);
    }, { signal: opts.signal, timeoutMs: opts.timeoutMs });
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    MODEL_PRESETS, estimateComplexity, estimateCost, ruleMatches,
    ModelRouter, OpenAICompatibleClient, isModelErrorRetryable, tierRank,
  };
}
