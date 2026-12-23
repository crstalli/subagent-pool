return {
  apply(ctx) {
    // ---- services (all optional; degrade gracefully) ----
    const fs = ctx.get('fs');
    const settings = ctx.get('settings');
    const agents = ctx.get('agents');
    const systemPrompt = ctx.get('systemPrompt');
    const agentDefaultModel = ctx.get('agentDefaultModel');
    const llm = ctx.get('llm');
    const timer = ctx.get('timer');
    // builtins are bare free vars in the sandbox (ctx is the apply param)
    const log = function (m) { try { console.log(m); } catch (e) {} };

    // Canonical config path: <profile>/config/subagent-pool-config.json.
    // Current DSH exposes the booted profile via the `profileContext`
    // service ({ dir, name, home }); older builds exposed a `profiles`
    // service with getActive(). Try both; if neither resolves, config is
    // unavailable rather than guessing a drive-specific absolute path
    // (the previous hardcoded /mnt/f/... path silently lost the pool
    // when the workspace moved drives).
    function resolveConfigPath() {
      try {
        var pc = (typeof ctx.get === 'function') ? ctx.get('profileContext') : null;
        if (pc && pc.dir) return pc.dir + '/config/subagent-pool-config.json';
      } catch (e) {}
      try {
        var pr = (typeof ctx.get === 'function') ? ctx.get('profiles') : null;
        var ap = pr && typeof pr.getActive === 'function' ? pr.getActive() : null;
        if (ap && ap.dir) return ap.dir + '/config/subagent-pool-config.json';
      } catch (e) {}
      return null;
    }
    const CONFIG_PATH = resolveConfigPath();
    const NS_SELECTION = 'subagent-model-selection';
    const NS_DEFAULT = 'agent-default-model';

    // Canonical thinking-effort ladder, escalation order (pi-ai vocabulary;
    // adapters advertise a subset of these ids). Unknown ids are never
    // ranked: comparisons only fire when both sides are on the ladder.
    const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    function effortRank(id) {
      const i = EFFORTS.indexOf(id);
      return i; // -1 when unknown
    }

