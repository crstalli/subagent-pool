// Subagent Pool — static host half (boot bundle).
// ESM cordis plugin: exports name, inject, apply.
// Ported from pool-host-v4.js dynamic plugin.

import { resolve as pathResolve } from 'node:path';
import Schema from '@deepseek-ai/schemastery';

export const name = 'subagent-pool';
export const inject = ['webServer', 'tools'];

// Declared Config schema: this makes the `subagent-pool` loader entry a
// *configurable plugin entry* (docs/user/develop/basic/config.md). The entry
// then (a) accepts config from cordis.yml, (b) is editable through the
// Settings GUI / `settings.update('subagent-pool', patch)`, and (c) shows up
// in the plugin manager's configure views. All top-level fields are volatile,
// so settings.update() applies them live without a plugin reload; the pool
// reads them via .get() (see readLive below). subagent_pool_config.json stays
// as a persistence mirror written by the /configure endpoint and imported at
// boot when present.
const RouteProfileSchema = Schema.object({
  thinking: Schema.string().default(''),
  speed: Schema.string().default(''),
  instructions: Schema.string().default(''),
  bestFor: Schema.string().default(''),
  avoidFor: Schema.string().default(''),
  notes: Schema.string().default('')
}).default({});
const RouteSchema = Schema.object({
  provider: Schema.string().min(1).required(),
  model: Schema.string().min(1).required(),
  cap: Schema.natural().default(1),
  tier: Schema.string().default(''),
  maxThinking: Schema.string().default(''),
  profile: RouteProfileSchema
});
// Schema is deliberately permissive at load time (the shipped cordis.patch.yml
// row uses enabled:false / totalCap:0 as the off state); runtime semantics
// (totalCap >= 1, non-empty routes) stay enforced by validateConfig().
export const Config = Schema.object({
  enabled: Schema.boolean().default(true).volatile(),
  totalCap: Schema.natural().default(2).volatile(),
  // totalCapAuto: when true, the effective global cap is the sum of the
  // route caps (one slot per configured subagent), recomputed live.
  totalCapAuto: Schema.boolean().default(false).volatile(),
  queueMaxWaitSec: Schema.number().min(0).default(300).volatile(),
  queueMaxLen: Schema.natural().default(20).volatile(),
  routes: Schema.array(RouteSchema).default([]).volatile(),
  // Auto-sync options
  autoSyncEnabled: Schema.boolean().default(false).volatile(),
  autoSyncIntervalSec: Schema.number().min(60).default(300).volatile(),
  autoSyncFilterRemoved: Schema.boolean().default(true).volatile(),
  autoSyncAddNew: Schema.boolean().default(false).volatile()
});

export function apply(ctx, config) {
  // ---- log helper ----
  const log = function (m) { try { console.log(m); } catch (e) {} };

  // Config path: try profile-level storage first (new), fall back to plugin dir (legacy)
  let CONFIG_PATH = null; // Will be set after ctx.get('profiles') is available
  const LEGACY_CONFIG_PATH = pathResolve(new URL('.', import.meta.url).pathname, 'subagent_pool_config.json');
  // Registered by @deepseek-ai/dsh-tool-subagent (model-selection-settings.js
  // exports name = 'subagent-model-selection-settings'); settings.update() takes
  // the profile entry id, so this must match exactly or every write throws
  // "No configurable plugin entry".
  const NS_SELECTION = 'subagent-model-selection-settings';
  const NS_DEFAULT = 'agent-default-model';

  // Track auto-sync state
  let autoSyncHandle = null;

  // Canonical thinking-effort ladder
  const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  function effortRank(id) {
    const i = EFFORTS.indexOf(id);
    return i;
  }

  // ---- live pool state ----
  let configState = null;
  let enabled = false;
  let reason = 'starting';
  const tracked = new Map();
  let sessions = null;
  let profiles = null;

  // Live Config-entry handle (exported `Config` above). Volatile fields arrive
  // as Volatile handles with .get(); plain values are used as-is. `cs()` is the
  // single read path for pool state so edits made through the Settings GUI /
  // settings.update('subagent-pool', …) take effect without a plugin reload.
  let liveCfg = config; // live Config-entry handles (declared `Config` schema above)
  function fieldOf(src, f, dflt) {
    const v = src ? src[f] : undefined;
    if (v === undefined || v === null) return dflt;
    return (typeof v.get === 'function') ? v.get() : v;
  }
  function field(f, dflt) { return fieldOf(liveCfg, f, dflt); }
  function readLive() {
    if (!liveCfg) return null;
    // Prefer a FRESH read of this entry through the settings service. The
    // apply-time Volatile handles in liveCfg can freeze at an old snapshot
    // (observed after a plugin reinstall swapped the entry generation): every
    // cs() then re-adopts the frozen config and overwrites newer writes made
    // through /configure or the Settings GUI. The settings service exposes
    // describe() (there is no settings.get()); its volatile projection of our
    // own entry is the authoritative current value. Fall back to the handles
    // when describe() is unavailable or our entry isn't in the listing.
    var src = liveCfg;
    if (settings && typeof settings.describe === 'function') {
      try {
        var list = settings.describe();
        if (Array.isArray(list)) {
          for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].ns === name && list[i].value && typeof list[i].value === 'object') {
              src = list[i].value;
              break;
            }
          }
        }
      } catch (e) { /* keep handles */ }
    }
    const cfg = {
      version: 3,
      enabled: fieldOf(src, 'enabled', true) === true,
      totalCap: Number(fieldOf(src, 'totalCap', 2)),
      totalCapAuto: fieldOf(src, 'totalCapAuto', false) === true,
      queueMaxWaitSec: Number(fieldOf(src, 'queueMaxWaitSec', 300)),
      queueMaxLen: Number(fieldOf(src, 'queueMaxLen', 20)),
      routes: fieldOf(src, 'routes', []),
      autoSyncEnabled: fieldOf(src, 'autoSyncEnabled', false) === true,
      autoSyncIntervalSec: Number(fieldOf(src, 'autoSyncIntervalSec', 300)),
      autoSyncFilterRemoved: fieldOf(src, 'autoSyncFilterRemoved', true) === true,
      autoSyncAddNew: fieldOf(src, 'autoSyncAddNew', false) === true
    };
    // Auto-sync fields are optional for backwards compatibility
    if (validateConfig(cfg)) return null; // invalid live value: keep last good
    return cfg;
  }
  // Adopt a (validated) config as the running state.
  function adopt(cfg, opts) {
    configState = cfg;
    enabled = (cfg.enabled === true);
    reason = enabled ? '' : 'disabled by configure';
    if (!opts || opts.namespace !== false) {
      if (enabled) applyNamespace(); else restoreNamespace();
    }
    processQueue();
    // Restart auto-sync timer with new settings
    if (cfg.autoSyncEnabled) {
      startAutoSyncTimer();
    } else {
      stopAutoSyncTimer();
    }
  }
  // Set once the settings entry has been synced with our persisted JSON at
  // boot (or the entry is authoritative because no JSON existed); before that,
  // cs() must not adopt entry defaults over the just-loaded JSON.
  let entrySynced = false;
  // Read path used everywhere below: syncs from the live entry when it changed
  // (e.g. an edit made in the Settings GUI), then returns the running state.
  function cs() {
    if (entrySynced) {
      const live = readLive();
      if (live && JSON.stringify(live) !== JSON.stringify(configState)) {
        adopt(live, { namespace: true });
        writeConfig(live).catch(function () {}); // keep the JSON mirror in sync
        // A live entry change (Settings GUI / cordis.yml edit) means the pool routes
        // changed — propagate to all sessions automatically.
        try {
          var am = (live.routes || [])
            .filter(function (r) { return r && r.cap > 0 && r.provider && r.model; })
            .map(function (r) { return { provider: r.provider, model: r.model }; });
          if (am.length > 0) syncAllSessions(am).catch(function () {});
        } catch (e) {}
      }
    }
    return configState;
  }

  // Sync the subagent/model-selection-policy to every live, agent-available,
  // non-archived session so pool config changes propagate without a restart.
  //
  // The DSH core projection (subagentModelSelectionPolicy) is first-write-wins:
  // apply() ignores events once policy !== null. To update EXISTING sessions we
  // bypass the event log and directly overwrite the projection cell's state in
  // the sessionProjections service's internal WeakMap. New sessions still get
  // the policy via the normal agent/created → append path.
  function overwriteProjectionCell(session, allowedModels) {
    if (!sessionProjections) return false;
    try {
      const reg = sessionProjections.registrations && sessionProjections.registrations.get('subagentModelSelectionPolicy');
      if (!reg || !reg.cells) return false;
      const cell = reg.cells.get(session);
      if (!cell) return false;
      cell.state = allowedModels.map((r) => ({ provider: r.provider, model: r.model }));
      return true;
    } catch (e) {
      return false;
    }
  }

  async function syncAllSessions(allowedModels) {
    if (!Array.isArray(allowedModels) || allowedModels.length === 0) return { synced: 0, skipped: 0, errors: 0 };
    if (!sessions) { log('pool: sync-all skipped — sessions service unavailable'); return { synced: 0, skipped: 0, errors: 0 }; }
    var archivedIds = [];
    try {
      if (workspaceRegistry && workspaceRegistry.archivedSessionIds) archivedIds = workspaceRegistry.archivedSessionIds;
    } catch (e) {}
    var list;
    try { list = sessions.list(); } catch (e) { log('pool: sync-all failed to list sessions: ' + e); return { synced: 0, skipped: 0, errors: 1 }; }
    if (!Array.isArray(list)) return { synced: 0, skipped: 0, errors: 0 };
    var synced = 0, skipped = 0, errors = 0;
    for (var i = 0; i < list.length; i++) {
      var session = list[i];
      if (!session || !session.id) { skipped++; continue; }
      // Skip archived sessions. Sync ALL others — even without a live agent attached,
      // overwriting the projection cell is harmless and ensures the policy is correct
      // when the agent is later created/attached.
      if (archivedIds.indexOf(session.id) !== -1) { skipped++; continue; }
      try {
        // 1. Append the event (works for sessions with null policy — new sessions).
        await session.append('subagent/model-selection-policy', { allowedModels: allowedModels });
        // 2. Directly overwrite the projection cell (works for sessions that already
        //    have a policy — bypasses the first-write-wins apply()).
        overwriteProjectionCell(session, allowedModels);
        synced++;
      } catch (e) {
        errors++;
        log('pool: sync-all append failed for ' + session.id + ': ' + (e && e.message ? e.message : String(e)));
      }
    }
    log('pool: sync-all complete — synced=' + synced + ' skipped=' + skipped + ' errors=' + errors);
    return { synced: synced, skipped: skipped, errors: errors };
  }

  // Effective global concurrency cap: in auto mode it is the sum of all
  // enabled route caps (min 1 so the pool stays valid when every route is
  // toggled off); otherwise the stored totalCap.
  function effCap() {
    const c = cs();
    if (c && c.totalCapAuto === true && Array.isArray(c.routes)) {
      let sum = 0;
      for (let i = 0; i < c.routes.length; i++) {
        const r = c.routes[i];
        if (r && Number.isInteger(r.cap) && r.cap > 0) sum += r.cap;
      }
      return Math.max(1, sum);
    }
    return (c && typeof c.totalCap === 'number') ? c.totalCap : 1;
  }

  // ---- queue state (in-memory only) ----
  let queue = [];
  let nextQid = 1;

  function queueMaxWaitMs() {
    if (cs() && typeof cs().queueMaxWaitSec === 'number' && cs().queueMaxWaitSec >= 1)
      return cs().queueMaxWaitSec * 1000;
    return 300 * 1000;
  }
  function queueMaxLen() {
    if (cs() && Number.isInteger(cs().queueMaxLen) && cs().queueMaxLen >= 1)
      return cs().queueMaxLen;
    return 20;
  }

  // ---- scoped service refs ----
  // fs is not a dsh service in the web profile — use Node built-ins directly.
  const fsPromises = import('node:fs/promises').then(m => m);
  let settings = null;
  let agents = null;
  let systemPrompt = null;
  let agentDefaultModel = null;
  let llm = null;
  let timer = null;
  let webServer = null;
  let workspaceRegistry = null;
  let sessionProjections = null;

  // ---- default route (leaf reads only) ----
  function defaultRoute() {
    try {
      if (settings) {
        const v = settings.get(NS_DEFAULT);
        if (v && v.provider && v.model) return { provider: v.provider, model: v.model };
      }
    } catch (e) {}
    try {
      if (agentDefaultModel) {
        const s = agentDefaultModel.currentSelection();
        if (s && s.provider && s.model) return { provider: s.provider, model: s.model };
      }
    } catch (e) {}
    return { provider: 'qwen_local', model: 'qwen38_27b_medium' };
  }

  // ---- config validation (v3 schema) ----
  function validateConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return 'config must be an object';
    if (typeof cfg.totalCap !== 'number' || !Number.isInteger(cfg.totalCap) || cfg.totalCap < 1) return 'totalCap must be a positive integer';
    if (!Array.isArray(cfg.routes) || cfg.routes.length < 1) return 'routes must be a non-empty array';
    const seen = new Set();
    for (let i = 0; i < cfg.routes.length; i++) {
      const r = cfg.routes[i];
      if (!r || typeof r !== 'object') return 'route must be an object';
      if (typeof r.provider !== 'string' || !r.provider.trim()) return 'route provider must be a non-empty string';
      if (typeof r.model !== 'string' || !r.model.trim()) return 'route model must be a non-empty string';
      if (typeof r.cap !== 'number' || !Number.isInteger(r.cap) || r.cap < 0) return 'route cap must be a non-negative integer (0 = disabled)';
      if (r.maxThinking !== undefined && r.maxThinking !== null) {
        if (typeof r.maxThinking !== 'string') return 'route maxThinking must be a string (empty = no cap)';
        if (r.maxThinking !== '' && effortRank(r.maxThinking) === -1) return 'route maxThinking must be one of: ' + EFFORTS.join(', ');
      }
      if (r.profile !== undefined && r.profile !== null) {
        if (typeof r.profile !== 'object' || Array.isArray(r.profile)) return 'route profile must be an object';
        const pf = r.profile;
        for (let j = 0; j < 6; j++) {
          const f = ['thinking', 'speed', 'instructions', 'bestFor', 'avoidFor', 'notes'][j];
          if (pf[f] !== undefined && pf[f] !== null && typeof pf[f] !== 'string') return 'profile.' + f + ' must be a string';
        }
      }
      const k = r.provider + '/' + r.model;
      if (seen.has(k)) return 'duplicate route ' + k;
      seen.add(k);
    }
    if (cfg.queueMaxWaitSec !== undefined && cfg.queueMaxWaitSec !== null) {
      if (typeof cfg.queueMaxWaitSec !== 'number' || !Number.isFinite(cfg.queueMaxWaitSec) || cfg.queueMaxWaitSec < 1) return 'queueMaxWaitSec must be a number >= 1';
    }
    if (cfg.queueMaxLen !== undefined && cfg.queueMaxLen !== null) {
      if (typeof cfg.queueMaxLen !== 'number' || !Number.isInteger(cfg.queueMaxLen) || cfg.queueMaxLen < 1) return 'queueMaxLen must be a positive integer';
    }
    return null;
  }

  // ---- fs load / write (via node:fs/promises, not the dsh fs service) ----
  
  // Resolve config path: prefer profile-level, fall back to legacy plugin dir
  async function resolveConfigPath() {
    // Profile-level storage whenever the profile dir is known. The existence
    // check this used to do made the profile path unreachable: the file only
    // ever existed after a write, so every write went to the plugin
    // directory inside node_modules — which any `pnpm install` / plugin
    // reinstall replaces, silently reverting the pool to the shipped routes.
    // writeConfig() creates the directory (mkdir recursive), so preferring the
    // profile path unconditionally is safe; loadConfig() still falls back to
    // the legacy file for reads when the profile-level one is absent.
    if (profiles) {
      try {
        const activeProfile = profiles.getActive?.();
        if (activeProfile && activeProfile.dir) {
          return pathResolve(pathResolve(activeProfile.dir, 'config'), 'subagent-pool-config.json');
        }
      } catch (e) {
        // Fall through to legacy path
      }
    }
    // Fall back to legacy plugin directory for backwards compatibility
    return LEGACY_CONFIG_PATH;
  }

  async function loadConfig() {
    return fsPromises.then(async (fsP) => {
      let resolvedPath;
      try {
        resolvedPath = await resolveConfigPath();
      } catch (e) {
        resolvedPath = LEGACY_CONFIG_PATH;
      }
      
      // Try resolved path, then legacy path
      try {
        const content = await fsP.readFile(resolvedPath, 'utf8');
        let cfg;
        try { cfg = JSON.parse(content); } catch (e) { return { config: null, enabled: false, reason: 'config is not valid JSON' }; }
        const verr = validateConfig(cfg);
        if (verr) return { config: null, enabled: false, reason: 'config invalid: ' + verr };
        if (cfg.enabled !== true) return { config: cfg, enabled: false, reason: 'config enabled is not true' };
        return { config: cfg, enabled: true, reason: '' };
      } catch (e) {
        // Try legacy path as fallback
        try {
          const content = await fsP.readFile(LEGACY_CONFIG_PATH, 'utf8');
          let cfg;
          try { cfg = JSON.parse(content); } catch (e) { return { config: null, enabled: false, reason: 'config is not valid JSON' }; }
          const verr = validateConfig(cfg);
          if (verr) return { config: null, enabled: false, reason: 'config invalid: ' + verr };
          if (cfg.enabled !== true) return { config: cfg, enabled: false, reason: 'config enabled is not true' };
          // Migrate: write to profile location
          try {
            await fsP.writeFile(LEGACY_CONFIG_PATH, JSON.stringify(cfg, null, 2), { encoding: 'utf8' });
          } catch (migrateErr) {}
          return { config: cfg, enabled: true, reason: '' };
        } catch (e2) {
          return { config: null, enabled: false, reason: 'config not found in profile or legacy location' };
        }
      }
    });
  }

  async function writeConfig(cfg) {
    return fsPromises.then(async (fsP) => {
      const resolved = await resolveConfigPath();
      const dir = pathResolve(resolved, '..');
      try {
        await fsP.mkdir(dir, { recursive: true });
      } catch (e) {}
      return fsP.writeFile(resolved, JSON.stringify(cfg, null, 2), { encoding: 'utf8' });
    });
  }

  // ---- accounting ----
  function isSubagent(agent) {
    return !!(agent && agent.session && agent.session.header && agent.session.header.origin === 'subagent');
  }
  function routeFor(agent) {
    const o = (agent && agent.options) ? agent.options : {};
    if (o.provider && o.model) return { provider: o.provider, model: o.model };
    const hdr = (agent && agent.session && agent.session.header) ? agent.session.header : {};
    if (hdr.parentSession && agents) {
      try {
        const p = agents.get(hdr.parentSession);
        if (p && p.options && p.options.provider && p.options.model) return { provider: p.options.provider, model: p.options.model };
      } catch (e) {}
    }
    return defaultRoute();
  }
  function counts() {
    const byRoute = {};
    let totalRunning = 0;
    const vals = tracked.values();
    for (const info of vals) {
      const k = info.route.provider + '/' + info.route.model;
      if (!byRoute[k]) byRoute[k] = { running: 0, idle: 0 };
      if (info.status === 'running') { byRoute[k].running++; totalRunning++; }
      else byRoute[k].idle++;
    }
    return { byRoute: byRoute, totalRunning: totalRunning };
  }

  // ---- agent lifecycle listeners ----
  function onCreated(p) {
    const a = p && p.agent;
    if (!isSubagent(a) || !a.id || tracked.has(a.id)) return;
    tracked.set(a.id, { id: a.id, route: routeFor(a), status: 'idle' });
    processQueue();
  }
  function onStatus(p) {
    const a = p && p.agent;
    if (!isSubagent(a) || !a.id) return;
    const st = (p && p.status) || 'idle';
    if (tracked.has(a.id)) tracked.get(a.id).status = st;
    else tracked.set(a.id, { id: a.id, route: routeFor(a), status: st });
    processQueue();
  }
  function onDisposed(p) {
    const a = p && p.agent;
    if (a && a.id) tracked.delete(a.id);
    processQueue();
  }

  // Live liveness signal for an agent. dsh-agent itself consults
  // agent.status ("running"/"idle", emitted by dsh-agent-loop's phase
  // transitions); there is no session.getSnapshot() on the agent object.
  // Returns null when the signal is unavailable so callers can defer.
  function readStatus(a) {
    try {
      if (a && typeof a.status === 'string') return a.status === 'running' ? 'running' : 'idle';
    } catch (e) {}
    return null;
  }

  // ---- reconciliation ----
  // tracked is only mutated by agent/created|status|disposed. When agent/disposed
  // never fires (archived/aborted sessions, agents kept alive after error) a
  // zombie entry keeps a route "running" forever — the route reads as exhausted
  // while nothing uses it. When agent/created is missed (restored sessions) a real
  // subagent is uncounted and its spawn bypasses the cap. reconcile() sweeps
  // tracked against the live agent registry to fix both directions.
  function reconcile() {
    if (!agents || typeof agents.list !== 'function') return null;
    let list;
    try { list = agents.list(); } catch (e) { return null; }
    if (!Array.isArray(list)) return null;
    let archived = null;
    try {
      if (workspaceRegistry && Array.isArray(workspaceRegistry.archivedSessionIds)) archived = workspaceRegistry.archivedSessionIds;
    } catch (e) {}
    const live = new Map();
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!a || !a.id || !isSubagent(a)) continue;
      const sid = (a.session && a.session.id) || null;
      // Archived sessions are invisible in the UI; don't let them hold a slot.
      if (archived && sid && archived.indexOf(sid) !== -1) continue;
      live.set(a.id, a);
    }
    let dropped = 0, adopted = 0;
    for (const entry of tracked) {
      if (!live.has(entry[0])) {
        const info = entry[1];
        tracked.delete(entry[0]);
        dropped++;
        log('pool: reconcile dropped zombie slot ' + entry[0] + ' (route ' + info.route.provider + '/' + info.route.model + ', was ' + info.status + ')');
      }
    }
    for (const entry of live) {
      const id = entry[0], a = entry[1];
      const st = readStatus(a);
      if (tracked.has(id)) {
        // Resync: a tracked entry stuck at 'running' while its agent is no
        // longer running (missed/stale agent/status events) would phantom-hold
        // a cap slot — the "route exhausted but nothing uses it" symptom.
        // When the live signal is absent (st === null) keep the tracked status
        // rather than blindly downgrading a genuinely running agent.
        const cur = tracked.get(id);
        if (st !== null && cur.status !== st) {
          log('pool: reconcile resynced ' + id + ' status ' + cur.status + ' -> ' + st);
          cur.status = st;
        }
        continue;
      }
      const rt = routeFor(a);
      tracked.set(id, { id: id, route: rt, status: st === null ? 'idle' : st });
      adopted++;
      log('pool: reconcile adopted missed subagent ' + id + ' on ' + rt.provider + '/' + rt.model + ' (' + (st === null ? 'idle' : st) + ')');
    }
    if (dropped || adopted) processQueue();
    return { dropped: dropped, adopted: adopted };
  }

  // ---- guard helpers ----
  function findRoute(route) {
    if (!cs() || !Array.isArray(cs().routes)) return undefined;
    for (let i = 0; i < cs().routes.length; i++) {
      const r = cs().routes[i];
      if (r.provider === route.provider && r.model === route.model) return r;
    }
    return undefined;
  }
  function listRoutes() {
    if (!cs() || !Array.isArray(cs().routes)) return 'none';
    return cs().routes.map(function (r) { return r.provider + '/' + r.model; }).join(', ');
  }
  function requestedRoute(args) {
    const a = (args && typeof args === 'object') ? args : {};
    if (typeof a.provider === 'string' && a.provider !== '' && typeof a.model === 'string' && a.model !== '') {
      return { provider: a.provider, model: a.model };
    }
    return defaultRoute();
  }
  function effortDecision(route, routeCfg, args) {
    if (!routeCfg) return null;
    const mt = (typeof routeCfg.maxThinking === 'string') ? routeCfg.maxThinking : '';
    if (mt === '') return null;
    const a = (args && typeof args === 'object') ? args : {};
    const effort = (typeof a.reasoning_effort === 'string') ? a.reasoning_effort : '';
    if (effort === '') return null;
    const er = effortRank(effort);
    const mr = effortRank(mt);
    if (er === -1 || mr === -1) return null;
    if (er > mr) {
      return { kind: 'deny', reason: 'Subagent pool: ' + route.provider + '/' + route.model + ' caps thinking at "' + mt + '" (you requested "' + effort + '"). Retry with reasoning_effort at or below "' + mt + '", or pick another route.' };
    }
    return null;
  }

  // ---- queue management ----
  function settleEntry(e, value) {
    if (e.settled) return;
    e.settled = true;
    if (e.stopTimer) { try { e.stopTimer(); } catch (err2) {} e.stopTimer = null; }
    if (e.signal && e.onAbort && typeof e.signal.removeEventListener === 'function') {
      try { e.signal.removeEventListener('abort', e.onAbort); } catch (err2) {}
    }
    const i = queue.indexOf(e);
    if (i !== -1) queue.splice(i, 1);
    e.resolve(value);
  }

  function flushQueue(msg) {
    const q = queue.slice();
    queue.length = 0;
    for (let i = 0; i < q.length; i++) settleEntry(q[i], { kind: 'deny', reason: 'Subagent pool: ' + msg });
  }

  function processQueue() {
    if (!enabled || !cs() || queue.length === 0) return;
    const c = counts();
    let totalRunning = c.totalRunning;
    const admitted = {};
    let admittedTotal = 0;
    for (let i = 0; i < queue.length; i++) {
      const e = queue[i];
      const rcfg = findRoute(e.route);
      if (!rcfg || rcfg.cap <= 0) {
        log('pool: queue reject ' + e.key + ' (route disabled or removed)');
        settleEntry(e, { kind: 'deny', reason: 'Subagent pool: route ' + e.key + ' is disabled (cap 0) or removed; use a configured route.' });
        i--;
        continue;
      }
      if (e.totalOnly) {
        if (totalRunning + admittedTotal < effCap()) {
          log('pool: queue admit total (waited ' + Math.round((Date.now() - e.since) / 1000) + 's)');
          settleEntry(e, null);
          i--;
        }
        continue;
      }
      const rk = (c.byRoute[e.key] ? c.byRoute[e.key].running : 0) + (admitted[e.key] || 0);
      if (rk >= rcfg.cap || totalRunning + admittedTotal >= effCap()) continue;
      admitted[e.key] = (admitted[e.key] || 0) + 1;
      admittedTotal++;
      log('pool: queue admit ' + e.key + ' (waited ' + Math.round((Date.now() - e.since) / 1000) + 's)');
      settleEntry(e, null);
      i--;
    }
  }

  function waitInQueue(route, key, signal, totalOnly) {
    if (!timer || typeof timer.timeout !== 'function') {
      return Promise.resolve({ kind: 'deny', reason: 'Subagent pool: at capacity and queueing unavailable (timer service missing); wait and retry.' });
    }
    if (queue.length >= queueMaxLen()) {
      return Promise.resolve({ kind: 'deny', reason: 'Subagent pool: queue is full (' + queue.length + ' waiting); try another route or retry in a moment.' });
    }
    return new Promise(function (resolve) {
      const e = {
        id: nextQid++,
        route: route,
        key: key,
        since: Date.now(),
        totalOnly: !!totalOnly,
        resolve: resolve,
        settled: false,
        stopTimer: null,
        onAbort: null,
        signal: null
      };
      if (signal && typeof signal === 'object') {
        if (signal.aborted === true) {
          queue.push(e);
          settleEntry(e, { kind: 'deny', reason: 'Subagent pool: request was already aborted.' });
          return;
        }
        if (typeof signal.addEventListener === 'function') {
          e.signal = signal;
          e.onAbort = function () {
            log('pool: queue abort ' + e.key);
            settleEntry(e, { kind: 'deny', reason: 'Subagent pool: request was aborted while waiting in the queue.' });
          };
          try { signal.addEventListener('abort', e.onAbort); } catch (err2) { e.signal = null; e.onAbort = null; }
        }
      }
      const maxWait = queueMaxWaitMs();
      e.stopTimer = timer.timeout(function () {
        log('pool: queue timeout ' + e.key + ' after ' + Math.round(maxWait / 1000) + 's');
        settleEntry(e, { kind: 'deny', reason: 'Subagent pool: waited ' + Math.round(maxWait / 1000) + 's in queue and no slot freed; retry later or use another route.' });
      }, maxWait);
      queue.push(e);
      log('pool: queue wait ' + key + ' (queue now ' + queue.length + ')');
      processQueue();
    });
  }

  // Async guard for the waterfall
  let lastBypassLog = 0;
  function guardAsync(exec) {
    if (!enabled || !cs()) {
      // Passthrough must be visible: without this log, "spawns without the
      // pool" leave no trace at all (rate-limited to once a minute).
      const now = Date.now();
      if (now - lastBypassLog > 60000) {
        lastBypassLog = now;
        log('pool: guard passthrough (enabled=' + enabled + ', configLoaded=' + (!!cs()) + ') — subagent spawns NOT pooled right now');
      }
      return Promise.resolve(null);
    }
    reconcile(); // fresh counts before deciding: drop zombie slots, adopt missed spawns
    const name = exec && exec.name;
    if (name === 'subagent' || name === 'subagent_fork') {
      const route = requestedRoute(exec && exec.arguments);
      const key = route.provider + '/' + route.model;
      const rcfg = findRoute(route);
      if (!rcfg) {
        return Promise.resolve({ kind: 'deny', reason: 'Subagent pool: ' + key + ' is not a configured route; use ' + listRoutes() + '.' });
      }
      const ed = effortDecision(route, rcfg, exec && exec.arguments);
      if (ed) return Promise.resolve(ed);
      const c = counts();
      const rc = c.byRoute[key] ? c.byRoute[key].running : 0;
      if (rcfg.cap <= 0) return Promise.resolve({ kind: 'deny', reason: 'Subagent pool: route ' + route.provider + '/' + route.model + ' has cap 0 (disabled).' });
      if (rc < rcfg.cap && c.totalRunning < effCap()) return Promise.resolve(null);
      return waitInQueue(route, key, exec && exec.signal, false);
    }
    if (name === 'workflow' || name === 'ralph') {
      const c = counts();
      if (c.totalRunning < effCap()) return Promise.resolve(null);
      return waitInQueue(defaultRoute(), 'total', exec && exec.signal, true);
    }
    return Promise.resolve(null);
  }

  // ---- status payload ----
  function routeView(r) {
    const c = counts();
    const k = r.provider + '/' + r.model;
    const x = c.byRoute[k] || { running: 0, idle: 0 };
    const v = {
      provider: r.provider, model: r.model, cap: r.cap,
      tier: r.tier,
      maxThinking: (typeof r.maxThinking === 'string') ? r.maxThinking : '',
      profile: null,
      running: x.running, idle: x.idle
    };
    if (r.profile && typeof r.profile === 'object') {
      v.profile = {
        thinking: r.profile.thinking || '',
        speed: r.profile.speed || '',
        instructions: r.profile.instructions || '',
        bestFor: r.profile.bestFor || '',
        avoidFor: r.profile.avoidFor || '',
        notes: r.profile.notes || ''
      };
    }
    return v;
  }
  function statusPayload() {
    try { reconcile(); } catch (e) {}
    const c = counts();
    const out = { enabled: enabled };
    if (cs() && Array.isArray(cs().routes)) {
      out.totalCap = effCap();
      out.totalCapAuto = cs().totalCapAuto === true;
      out.totalCapStored = (typeof cs().totalCap === 'number') ? cs().totalCap : 2;
      out.totalRunning = c.totalRunning;
      out.routes = cs().routes.map(routeView);
      // Tracked routes that no config row covers (spawns that bypassed the
      // guard, e.g. workflow-internal agent() calls): surface them so the
      // per-route lines sum to totalRunning instead of silently disagreeing.
      const cfgKeys = {};
      for (let i = 0; i < cs().routes.length; i++) {
        const r = cs().routes[i];
        if (r && r.provider && r.model) cfgKeys[r.provider + '/' + r.model] = true;
      }
      const unconfigured = [];
      for (const k in c.byRoute) {
        if (cfgKeys[k]) continue;
        unconfigured.push({ key: k, running: c.byRoute[k].running, idle: c.byRoute[k].idle });
      }
      if (unconfigured.length > 0) out.unconfigured = unconfigured;
      out.queue = {
        total: queue.length,
        maxLen: queueMaxLen(),
        maxWaitSec: Math.round(queueMaxWaitMs() / 1000),
        perRoute: {},
        waiting: []
      };
      for (let i = 0; i < queue.length; i++) {
        const e = queue[i];
        const k = e.totalOnly ? 'total-cap' : e.key;
        out.queue.perRoute[k] = (out.queue.perRoute[k] || 0) + 1;
        out.queue.waiting.push({ id: e.id, route: k, waitingSec: Math.round((Date.now() - e.since) / 1000) });
      }
      // Add auto-sync status
      out.autoSync = {
        enabled: cs().autoSyncEnabled === true,
        intervalSec: cs().autoSyncIntervalSec || 300,
        filterRemoved: cs().autoSyncFilterRemoved !== false,
        addNew: cs().autoSyncAddNew === true
      };
    }
    if (!enabled) out.inactiveReason = reason;
    return out;
  }

  // ---- settings namespace ----
  let prevSelection = null;
  let hasPrev = false;
  let nsActivated = false;
  function savePrevSelection() {
    try {
      if (settings) { const desc = settings.describe().find(r => r.ns === NS_SELECTION); if (desc) { prevSelection = desc.value; hasPrev = !!prevSelection; } }
    } catch (e) {}
  }
  function applyNamespace(retry) {
    if (!settings || !cs()) return Promise.resolve();
    if (!nsActivated) savePrevSelection();
    nsActivated = true;
    const allowedModels = cs().routes.map(function (r) { return { provider: r.provider, model: r.model }; });
    return settings.update(NS_SELECTION, { enabled: true, allowedModels: allowedModels }).then(function () {
      log('pool: namespace applied (' + NS_SELECTION + ', ' + allowedModels.length + ' routes)');
    }).catch(function (e) {
      log('pool: namespace update failed: ' + e);
      // The owning entry may not be registered yet when the pool activates;
      // retry briefly instead of silently dropping the steering.
      if ((retry || 0) < 10) setTimeout(function () { applyNamespace((retry || 0) + 1); }, 3000);
    });
  }
  function restoreNamespace() {
    if (!settings || !nsActivated) return Promise.resolve();
    nsActivated = false;
    const patch = (hasPrev && prevSelection)
      ? { enabled: !!prevSelection.enabled, allowedModels: prevSelection.allowedModels || [] }
      : { enabled: false, allowedModels: [] };
    return settings.update(NS_SELECTION, patch).catch(function (e) { log('pool: namespace restore failed: ' + e); });
  }

  // ---- boot ----
  // Push the persisted JSON into the now-configurable `subagent-pool` entry so
  // the Settings GUI / cordis.yml view shows the live pool config (one-time
  // migration for installs that predate the Config schema).
  function pushEntry(cfg, retry) {
    if (!settings) return Promise.resolve(false);
    const patch = {
      enabled: cfg.enabled === true,
      totalCap: cfg.totalCap,
      totalCapAuto: cfg.totalCapAuto === true,
      queueMaxWaitSec: cfg.queueMaxWaitSec,
      queueMaxLen: cfg.queueMaxLen,
      routes: cfg.routes,
      autoSyncEnabled: cfg.autoSyncEnabled === true,
      autoSyncIntervalSec: cfg.autoSyncIntervalSec || 300,
      autoSyncFilterRemoved: cfg.autoSyncFilterRemoved !== false,
      autoSyncAddNew: cfg.autoSyncAddNew === true
    };
    return settings.update(name, patch).then(function () {
      log('pool: settings entry applied (subagent-pool)');
      return true;
    }).catch(function (e) {
      log('pool: settings entry update failed: ' + e);
      if ((retry || 0) < 10) return new Promise(function (res) {
        setTimeout(function () { res(pushEntry(cfg, (retry || 0) + 1)); }, 3000);
      });
      return false;
    });
  }
  function boot() {
    return loadConfig().then(function (res) {
      const finish = function () {
        // Entry is authoritative from here on; cs() picks up GUI edits live.
        entrySynced = true;
        const live = readLive();
        if (live) { adopt(live, { namespace: false }); } else { 
          configState = res.config; 
          enabled = res.enabled; 
          reason = res.reason;
          // Set default auto-sync values if not present
          if (configState) {
            configState.autoSyncEnabled = configState.autoSyncEnabled || false;
            configState.autoSyncIntervalSec = configState.autoSyncIntervalSec || 300;
            configState.autoSyncFilterRemoved = configState.autoSyncFilterRemoved !== false;
            configState.autoSyncAddNew = configState.autoSyncAddNew || false;
          }
        }
        log('pool: ' + (enabled ? 'active' : 'inactive') + (reason ? ' (' + reason + ')' : ''));
        if (enabled) applyNamespace(); else restoreNamespace();
        processQueue();
        // Start auto-sync timer if enabled
        if (enabled && configState && configState.autoSyncEnabled) {
          startAutoSyncTimer();
        }
        return null;
      };
      if (res.config) {
        // JSON exists: migrate it into the settings entry, then read live.
        return pushEntry(res.config, 0).then(finish);
      }
      return finish();
    });
  }

  // ---- register side effects (reversible via ctx.effect) ----
  function registerEffects() {
    ctx.on('agent/created', onCreated);
    // After dsh-tool-subagent's own agent/created handler sets the initial policy
    // from the settings namespace, force the session's projection cell to match the
    // CURRENT pool config. This runs second because this plugin loads after
    // @deepseek-ai/dsh-tool-subagent, so new sessions always get the live pool routes
    // even if the namespace entry is stale.
    ctx.on('agent/created', function (p) {
      try {
        const a = p && p.agent;
        if (!a || !a.session) return;
        if (!enabled || !cs()) return;
        var am = (cs().routes || [])
          .filter(function (r) { return r && r.cap > 0 && r.provider && r.model; })
          .map(function (r) { return { provider: r.provider, model: r.model }; });
        if (am.length === 0) return;
        a.session.append('subagent/model-selection-policy', { allowedModels: am }).catch(function () {});
        overwriteProjectionCell(a.session, am);
      } catch (e) {}
    });
    ctx.on('agent/status', onStatus);
    ctx.on('agent/disposed', onDisposed);
    ctx.on('agent/error', function (p) {
      if (p && p.agent && p.agent.id) processQueue();
    });

    ctx.on('tools/pre-execute', function (exec, next) {
      return guardAsync(exec)
        .then(function (d) {
          if (d !== null) return d;
          return next();
        })
        .catch(function (e) {
          return { kind: 'deny', reason: 'Subagent pool guard error: ' + (e && e.message ? e.message : String(e)) };
        });
    });

    // Model-facing tool: pool_status — shows current pool routes, caps, running counts,
    // and queue depth. Lets agents see the live pool config via tool call (not just REST).
    try {
      ctx.tools.register({
        name: 'pool_status',
        description: 'Show the subagent pool status: configured routes with caps, currently running subagents per route, total running vs cap, and queue depth. Call with no arguments to see what subagent models are available and how busy each is.',
        parameters: {},
        // DSH 0.2.2 requires a canonical output declaration (same pattern as dsh-sim-records).
        output: {
          schema: { type: 'string' },
          render: function (_args, value) { return [{ type: 'text', text: String(value) }]; }
        },
        execute: function () {
          if (!enabled || !cs()) return 'Subagent pool is disabled or not configured.';
          try { reconcile(); } catch (e) {}
          const c = counts();
          const lines = [];
          lines.push('Subagent pool: enabled, total cap ' + effCap() + (cs().totalCapAuto === true ? ' (auto = sum of route caps)' : '') + ', running ' + c.totalRunning + ', queued ' + queue.length);
          lines.push('');
          lines.push('Routes (provider/model — cap, running, tier, best for):');
          for (let i = 0; i < cs().routes.length; i++) {
            const r = cs().routes[i];
            const key = r.provider + '/' + r.model;
            const rc = c.byRoute[key] ? c.byRoute[key].running : 0;
            const p = r.profile || {};
            const parts = ['  ' + key + ' — cap ' + r.cap + ', running ' + rc];
            if (r.tier) parts.push('tier=' + r.tier);
            if (p.bestFor) parts.push('best for: ' + p.bestFor);
            if (r.maxThinking) parts.push('max thinking: ' + r.maxThinking);
            lines.push(parts.join(' | '));
          }
          // Tracked routes with no config row (spawns that bypassed the guard)
          // so the lines sum to totalRunning instead of silently disagreeing.
          const cfgKeys = {};
          for (let i = 0; i < cs().routes.length; i++) {
            const r = cs().routes[i];
            if (r && r.provider && r.model) cfgKeys[r.provider + '/' + r.model] = true;
          }
          for (const k in c.byRoute) {
            if (cfgKeys[k]) continue;
            lines.push('  ' + k + ' — NOT CONFIGURED (running ' + c.byRoute[k].running + ', idle ' + c.byRoute[k].idle + ') — spawned outside the pool routes');
          }
          return lines.join('\n');
        }
      });
    } catch (e) {
      log('pool: pool_status tool registration failed: ' + e);
    }

    if (systemPrompt) {
      systemPrompt.section({
        name: 'subagent-pool',
        order: 1000,
        text: function () {
          if (!enabled || !cs()) return '';
          const lines = [];
          lines.push('Subagent pool active: max ' + effCap() + ' concurrent' + (cs().totalCapAuto === true ? ' (auto = sum of route caps)' : '') + '. Routes (pick the one that fits the task):');
          for (let i = 0; i < cs().routes.length; i++) {
            const r = cs().routes[i];
            const p = r.profile || {};
            const cap = (typeof r.maxThinking === 'string' && r.maxThinking !== '') ? 'max thinking ' + r.maxThinking : 'no thinking cap';
            const desc = [];
            if (p.bestFor) desc.push('good for: ' + p.bestFor);
            if (p.avoidFor) desc.push('avoid: ' + p.avoidFor);
            if (p.thinking) desc.push('thinking=' + p.thinking);
            if (p.speed) desc.push('speed=' + p.speed);
            if (p.instructions) desc.push('instructions: ' + p.instructions);
            if (p.notes) desc.push(p.notes);
            lines.push('- ' + r.provider + '/' + r.model + ' (cap ' + r.cap + ', ' + cap + ')' + (desc.length ? ': ' + desc.join('; ') : ''));
          }
          if (queue.length > 0) {
            const parts = {};
            for (let i = 0; i < queue.length; i++) {
              const k = queue[i].totalOnly ? 'total-cap' : queue[i].key;
              parts[k] = (parts[k] || 0) + 1;
            }
            const desc = [];
            for (const k in parts) desc.push(parts[k] + ' on ' + k);
            lines.push('Queue: ' + queue.length + ' request(s) waiting (' + desc.join(', ') + '). At-capacity requests wait for a free slot (up to ' + Math.round(queueMaxWaitMs() / 1000) + 's each) and are admitted automatically as slots free.');
          }
          lines.push('Routing: prefer ' + listRoutes() + ' (profile above). Pick by task depth, not by availability. Unconfigured routes and over-cap thinking levels are denied; at-capacity routes wait in the queue automatically.');
          return lines.join('\n');
        }
      });
    }

    if (settings) {
      ctx.effect(function () {
        return function () { restoreNamespace().catch(function () {}); };
      }, 'subagent-pool-ns-restore');
    }

    if (timer && typeof timer.interval === 'function') {
      // Adaptive safety-net sweep. Every observation path (guardAsync, the
      // statusPayload REST poll, the pool_status tool) reconciles on demand
      // and agent lifecycle events drive processQueue, so this timer only
      // catches MISSED events. Keep the fast cadence only while subagents are
      // tracked or spawns are queued; when the pool is idle there is nothing
      // that can drift at 5s resolution, so sweep slowly instead.
      let sweepHandle = null;
      const cancelSweep = function () {
        if (sweepHandle) { try { sweepHandle(); } catch (e) {} sweepHandle = null; }
      };
      const scheduleSweep = function () {
        cancelSweep();
        const busy = tracked.size > 0 || queue.length > 0;
        sweepHandle = timer.interval(function () {
          try { reconcile(); } catch (e) {}
          processQueue();
          scheduleSweep();
        }, busy ? 5000 : 60000);
      };
      ctx.effect(function () {
        scheduleSweep();
        return cancelSweep;
      }, 'subagent-pool-queue-sweep');
    }

    ctx.effect(function () {
      return function () { flushQueue('stopped while request was waiting in the queue.'); };
    }, 'subagent-pool-queue-flush');
  }

  // ---- Auto-sync functionality ----
  
  // Discover all available models from all providers.
  //
  // Two independent sources, UNIONed per provider:
  //   llm.listModels(provider)      — the adapter's registry (what spawning
  //                                  resolves through; what pool_status shows)
  //   llm.discoverModels(ns, ...)   — live endpoint interrogation (models the
  //                                  registry has not caught up with)
  // They genuinely disagree (qwen/qwen4-35b-a3b is registry-only;
  // moonshotai/kimi-k3.1-pro is discovery-only), so a model reachable by
  // either path is callable. A provider whose merged list is EMPTY means
  // "unknown" (no discovery support / transient failure) — never "gone".
  // Only a provider absent from this map is gone.
  async function discoverAllModels() {
    var discovered = { byProvider: {}, allModels: [] };
    if (!llm) return discovered;
    try {
      var configurableProviders = llm.listConfigurableProviders?.() || [];
      for (var p of configurableProviders) {
        var ids = {};
        // Source 1: adapter registry (what the pool can actually spawn).
        try {
          var registry = await llm.listModels(p.provider).catch(() => []);
          for (var m of registry) ids[m.id] = true;
        } catch (e) { log('pool: listModels failed for ' + p.provider + ': ' + (e.message || e)); }
        // Source 2: live endpoint discovery.
        try {
          var models = await llm.discoverModels(p.settingsNs, { provider: p.provider }).catch(() => []);
          for (var m2 of models) ids[m2.id] = true;
        } catch (e) { log('pool: discoverModels failed for ' + p.provider + ': ' + (e.message || e)); }
        var modelIds = Object.keys(ids);
        discovered.byProvider[p.provider] = modelIds;
        for (var i = 0; i < modelIds.length; i++) discovered.allModels.push({ provider: p.provider, model: modelIds[i] });
      }
    } catch (e) {
      log('pool: listConfigurableProviders failed: ' + (e.message || e));
    }
    return discovered;
  }
  // True when a route's PROVIDER provably no longer exists: absent from the
  // discovered provider set. Model-level removal is deliberately NOT judged:
  // the three naming sources disagree in practice (the registry lists
  // "qwen4" while the callable route id is "qwen/qwen4-35b-a3b", which
  // appears in NEITHER list yet serves traffic successfully), so absence from
  // a catalog proves nothing about a working route. Only a vanished provider
  // is safe to prune; a dead model is removed by hand (or by monitoring).
  function modelProvablyRemoved(discovered, provider, model) {
    var byProvider = discovered && discovered.byProvider ? discovered.byProvider : {};
    return byProvider[provider] === undefined;            // provider itself is gone
  }

  // Perform auto-sync: filter removed routes, optionally add new ones
  async function autoSync(cfg, opts) {
    var discovered = await discoverAllModels();
    var removed = [];
    var added = [];
    var originalRoutes = cfg.routes.filter(r => r.cap > 0);

    // No discovery data at all: abort rather than prune everything (a total
    // listConfigurableProviders failure must not empty the pool).
    if (Object.keys(discovered.byProvider).length === 0) {
      log('pool: auto-sync aborted — no discovery data');
      return { removed: [], added: [], changed: false, routes: originalRoutes };
    }

    // Filter removed routes
    if (opts && opts.filterRemoved) {
      for (var r of originalRoutes) {
        if (modelProvablyRemoved(discovered, r.provider, r.model)) {
          removed.push({ provider: r.provider, model: r.model, reason: 'deleted' });
        }
      }
    }

    // Auto-add new routes (if enabled and we have discovery data)
    if (opts && opts.addNew && discovered.allModels.length > 0) {
      var existingKeys = new Set(originalRoutes.map(r => r.provider + '/' + r.model));
      for (var entry of discovered.allModels) {
        var key = entry.provider + '/' + entry.model;
        if (!existingKeys.has(key)) {
          // Create a default route for the new model
          var newRoute = {
            provider: entry.provider,
            model: entry.model,
            cap: 1,
            tier: '',
            maxThinking: '',
            profile: {}
          };
          added.push({ provider: entry.provider, model: entry.model });
        }
      }
    }

    // Build new routes list
    var allProviders = discovered.byProvider;
    var newRoutes = [];
    
    for (var r of originalRoutes) {
      if (!modelProvablyRemoved(discovered, r.provider, r.model)) {
        // Keep existing route (available, or undiscoverable-but-not-gone)
        newRoutes.push(r);
      }
      // Otherwise the route is provably gone and already recorded in removed.
    }

    // Add new routes if enabled
    if (opts && opts.addNew) {
      for (var entry of discovered.allModels) {
        var key = entry.provider + '/' + entry.model;
        if (!originalRoutes.some(r => r.provider + '/' + r.model === key)) {
          newRoutes.push({
            provider: entry.provider,
            model: entry.model,
            cap: 1,
            tier: '',
            maxThinking: '',
            profile: {}
          });
        }
      }
    }

    // If we made changes, update the config
    var changed = removed.length > 0 || added.length > 0;
    if (changed) {
      var updated = Object.assign({}, cfg);
      updated.routes = newRoutes;
      // Filter to only positive-capacity routes
      if (opts && opts.filterRemoved) {
        updated.routes = updated.routes.filter(r => !removed.some(re => re.provider === r.provider && re.model === r.model));
      }
      try {
        await writeConfig(updated);
        entrySynced = true;
        if (settings) {
          await settings.update(name, {
            enabled: updated.enabled === true,
            totalCap: updated.totalCap,
            totalCapAuto: updated.totalCapAuto === true,
            queueMaxWaitSec: updated.queueMaxWaitSec,
            queueMaxLen: updated.queueMaxLen,
            routes: updated.routes,
            autoSyncEnabled: updated.autoSyncEnabled === true,
            autoSyncIntervalSec: updated.autoSyncIntervalSec,
            autoSyncFilterRemoved: updated.autoSyncFilterRemoved !== false,
            autoSyncAddNew: updated.autoSyncAddNew === true
          }).catch(function (e) { log('pool: auto-sync settings update failed: ' + e); });
        }
        adopt(updated, { namespace: true });
        // Sync all sessions with new routes
        var syncModels = newRoutes
          .filter(function (r) { return r.cap > 0; })
          .map(function (r) { return { provider: r.provider, model: r.model }; });
        if (syncModels.length > 0) {
          syncAllSessions(syncModels).catch(function (e) { log('pool: auto-sync session sync failed: ' + e); });
        }
      } catch (e) {
        log('pool: auto-sync config write failed: ' + e);
      }
    }

    return { removed, added, changed, routes: newRoutes };
  }

  // Start auto-sync timer
  function startAutoSyncTimer() {
    stopAutoSyncTimer();
    if (!enabled || !configState || !configState.autoSyncEnabled) return;
    var interval = configState.autoSyncIntervalSec || 300;
    autoSyncHandle = setInterval(async () => {
      if (!configState || !configState.autoSyncEnabled) return;
      try {
        var result = await autoSync(configState, {
          filterRemoved: configState.autoSyncFilterRemoved !== false,
          addNew: configState.autoSyncAddNew === true
        });
        if (result.changed) {
          log('pool: auto-sync changed ' + result.removed.length + ' removed, ' + result.added.length + ' added');
        }
      } catch (e) {
        log('pool: auto-sync tick failed: ' + e);
      }
    }, interval * 1000);
    log('pool: auto-sync timer started (interval: ' + interval + 's)');
  }

  // Stop auto-sync timer
  function stopAutoSyncTimer() {
    if (autoSyncHandle) {
      clearInterval(autoSyncHandle);
      autoSyncHandle = null;
      log('pool: auto-sync timer stopped');
    }
  }

  // ---- HTTP routes for the client half ----
  function registerRoutes() {
    if (!webServer) return;

    const send = function (res, status, body) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    const readBody = function (req) {
      return new Promise(function (resolve) {
        const chunks = [];
        let total = 0;
        for (let c of req) {
          total += c.length;
          if (total > 64 * 1024) {
            req.destroy();
            resolve(undefined);
            return;
          }
          chunks.push(c);
        }
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
    };

    // GET /subagent-pool/status
    webServer.register({
      name: 'pool-status',
      kind: 'exact',
      path: '/subagent-pool/status',
      handler: async function (req, res) {
        send(res, 200, statusPayload());
      }
    });

    // GET /subagent-pool/models
    webServer.register({
      name: 'pool-models',
      kind: 'exact',
      path: '/subagent-pool/models',
      handler: async function (req, res) {
        if (!llm) { send(res, 200, { ok: false, error: 'llm service unavailable' }); return; }
        let providers;
        try {
          providers = llm.listProviders();
        } catch (e) {
          send(res, 200, { ok: false, error: 'listProviders failed: ' + (e && e.message ? e.message : String(e)) });
          return;
        }
        const out = [];
        const pending = [];
        for (let i = 0; i < providers.length; i++) {
          const p = providers[i];
          const entry = { id: p.id, name: p.name || p.id, models: [] };
          out.push(entry);
          pending.push(
            llm.listModels(p.id).then(function (ms) {
              entry.models = ms.map(function (m) {
                return { id: m.id, name: m.name || m.id, description: m.description || '' };
              });
            }).catch(function (e) {
              entry.error = e && e.message ? e.message : String(e);
            })
          );
        }
        const result = await Promise.all(pending).then(function () { return { ok: true, providers: out }; });
        send(res, 200, result);
      }
    });

    // GET /subagent-pool/model-info?provider=X&model=Y
    webServer.register({
      name: 'pool-model-info',
      kind: 'exact',
      path: '/subagent-pool/model-info',
      handler: async function (req, res) {
        if (!llm) { send(res, 200, { ok: false, error: 'llm service unavailable' }); return; }
        var url = new URL(req.url, 'http://localhost');
        var p = url.searchParams.get('provider') || '';
        var m = url.searchParams.get('model') || '';
        if (typeof p !== 'string' || p === '' || typeof m !== 'string' || m === '') {
          send(res, 200, { ok: false, error: 'provider and model are required' });
          return;
        }
        try {
          const info = await llm.resolveModelInfo(p, m);
          const out = {
            ok: true,
            model: info.id,
            name: info.name || info.id,
            contextWindow: (info.context && typeof info.context.contextWindow === 'number') ? info.context.contextWindow : null,
            defaultMaxTokens: (typeof info.defaultMaxTokens === 'number') ? info.defaultMaxTokens : null,
            reasoning: null
          };
          if (info.reasoning && typeof info.reasoning === 'object') {
            out.reasoning = {
              efforts: (info.reasoning.efforts || []).map(function (e) {
                return { id: e.id, name: e.name || e.id, description: e.description || '' };
              }),
              defaultEffort: info.reasoning.defaultEffort || null
            };
          }
          send(res, 200, out);
        } catch (e) {
          send(res, 200, { ok: false, error: e && e.message ? e.message : String(e) });
        }
      }
    });

    // GET /subagent-pool/policy?sessionId=... — read the current projection cell state for a session (debug/test)
    webServer.register({
      name: 'pool-policy-debug',
      kind: 'exact',
      path: '/subagent-pool/policy',
      handler: async function (req, res) {
        var url = new URL(req.url, 'http://localhost');
        var sessionId = url.searchParams.get('sessionId') || '';
        if (!sessionId) { send(res, 200, { ok: false, error: 'sessionId required' }); return; }
        var s = sessions && sessions.get(sessionId);
        if (!s) { send(res, 200, { ok: false, error: 'session not found' }); return; }
        var cellState = null;
        try {
          if (sessionProjections && sessionProjections.registrations) {
            var reg = sessionProjections.registrations.get('subagentModelSelectionPolicy');
            if (reg && reg.cells) {
              var cell = reg.cells.get(s);
              cellState = cell ? cell.state : null;
            }
          }
        } catch (e) { cellState = 'error: ' + e.message; }
        // Also read via the official handle if available
        var handleState = null;
        try {
          if (sessionProjections && sessionProjections.stateOf) {
            handleState = sessionProjections.stateOf(s, 'subagentModelSelectionPolicy');
          }
        } catch (e) {}
        send(res, 200, { ok: true, sessionId: sessionId, cellState: cellState, handleState: handleState });
      }
    });


    // POST /subagent-pool/sync-model-selection — update a session's model selection policy
    // with the current pool routes (allows adding models to existing sessions without restart)
    webServer.register({
      name: 'pool-sync-model-selection',
      kind: 'exact',
      path: '/subagent-pool/sync-model-selection',
      handler: async function (req, res) {
        if (req.method !== 'POST') { send(res, 200, { ok: false, error: 'POST required' }); return; }
        var body = '';
        req.on('data', function (chunk) { body += chunk; });
        req.on('end', async function () {
          try {
            var data = JSON.parse(body || '{}');
            var sessionId = data.sessionId;
            if (!sessionId) { send(res, 200, { ok: false, error: 'sessionId required' }); return; }
            var cfg = cs();
            if (!cfg) { send(res, 200, { ok: false, error: 'pool not configured' }); return; }
            // Build allowedModels from pool routes
            var allowedModels = cfg.routes
              .filter(function (r) { return r.cap > 0; })
              .map(function (r) { return { provider: r.provider, model: r.model }; });
            if (allowedModels.length === 0) { send(res, 200, { ok: false, error: 'no active routes' }); return; }
            // Get sessions service to append the policy event
            var sessions = ctx.get('sessions');
            if (!sessions) { send(res, 200, { ok: false, error: 'sessions service unavailable' }); return; }
            var session = sessions.get(sessionId);
            if (!session) { send(res, 200, { ok: false, error: 'session not found' }); return; }
            // Append the model-selection-policy event (for new/null-policy sessions)
            // AND directly overwrite the projection cell (for existing sessions,
            // bypassing the first-write-wins apply()).
            await session.append('subagent/model-selection-policy', { allowedModels });
            var overwritten = overwriteProjectionCell(session, allowedModels);
            send(res, 200, { ok: true, message: 'Model selection synced', allowedModels, cellOverwritten: overwritten });
          } catch (e) {
            send(res, 200, { ok: false, error: 'sync failed: ' + (e && e.message ? e.message : String(e)) });
          }
        });
      }
    });

    // POST /subagent-pool/sync-all — sync ALL live, agent-available, non-archived sessions
    // with the current pool routes. Use after a restart or when sessions have stale policies.
    webServer.register({
      name: 'pool-sync-all',
      kind: 'exact',
      path: '/subagent-pool/sync-all',
      handler: async function (req, res) {
        if (req.method !== 'POST') { send(res, 200, { ok: false, error: 'POST required' }); return; }
        try {
          var cfg = cs();
          if (!cfg) { send(res, 200, { ok: false, error: 'pool not configured' }); return; }
          var allowedModels = cfg.routes
            .filter(function (r) { return r.cap > 0; })
            .map(function (r) { return { provider: r.provider, model: r.model }; });
          if (allowedModels.length === 0) { send(res, 200, { ok: false, error: 'no active routes' }); return; }
          var result = await syncAllSessions(allowedModels);
          send(res, 200, { ok: true, allowedModels, sync: result });
        } catch (e) {
          send(res, 200, { ok: false, error: 'sync-all failed: ' + (e && e.message ? e.message : String(e)) });
        }
      }
    });

    // POST /subagent-pool/auto-sync — auto-discover available providers/models and sync routes
    // Returns { removed: [], added: [] } showing changes made
    webServer.register({
      name: 'pool-auto-sync',
      kind: 'exact',
      path: '/subagent-pool/auto-sync',
      handler: async function (req, res) {
        if (req.method !== 'POST') { send(res, 200, { ok: false, error: 'POST required' }); return; }
        try {
          var cfg = cs();
          if (!cfg || !cfg.enabled) { send(res, 200, { ok: false, error: 'pool not enabled' }); return; }
          var autoSyncOpts = {
            filterRemoved: cfg.autoSyncFilterRemoved !== false,
            addNew: cfg.autoSyncAddNew === true
          };
          var result = await autoSync(cfg, autoSyncOpts);
          send(res, 200, { ok: true, autoSync: result });
        } catch (e) {
          send(res, 200, { ok: false, error: 'auto-sync failed: ' + (e && e.message ? e.message : String(e)) });
        }
      }
    });

    // GET /subagent-pool/auto-sync-status — returns current auto-sync state and available providers
    webServer.register({
      name: 'pool-auto-sync-status',
      kind: 'exact',
      path: '/subagent-pool/auto-sync-status',
      handler: async function (req, res) {
        if (req.method !== 'GET') { send(res, 200, { ok: false, error: 'GET required' }); return; }
        try {
          var cfg = cs();
          if (!cfg) { send(res, 200, { ok: false, error: 'pool not configured' }); return; }
          
          // Discover available providers and models
          var discovery = { providers: [], byProvider: {} };
          if (llm) {
            try {
              var allProviders = llm.listConfigurableProviders?.() || [];
              discovery.providers = await Promise.all(allProviders.map(async (p) => {
                var models = [];
                try {
                  models = await llm.discoverModels(p.settingsNs, { provider: p.provider }).catch(() => []);
                } catch (e) {
                  log('pool: discoverModels failed for ' + p.provider + ': ' + (e.message || e));
                }
                return {
                  provider: p.provider,
                  name: p.name || p.provider,
                  models: models.map(m => m.id)
                };
              }));
              discovery.byProvider = {};
              for (var p of discovery.providers) {
                discovery.byProvider[p.provider] = p.models;
              }
            } catch (e) {
              log('pool: listConfigurableProviders failed: ' + (e.message || e));
            }
          }
          
          send(res, 200, {
            ok: true,
            autoSync: {
              enabled: cfg.autoSyncEnabled === true,
              intervalSec: cfg.autoSyncIntervalSec,
              filterRemoved: cfg.autoSyncFilterRemoved !== false,
              addNew: cfg.autoSyncAddNew === true
            },
            routes: cfg.routes,
            discovery: discovery
          });
        } catch (e) {
          send(res, 200, { ok: false, error: 'auto-sync-status failed: ' + (e && e.message ? e.message : String(e)) });
        }
      }
    });

    // GET /subagent-pool/configure?config=BASE64
    webServer.register({
      name: 'pool-configure',
      kind: 'exact',
      path: '/subagent-pool/configure',
      handler: async function (req, res) {
        var url = new URL(req.url, 'http://localhost');
        var configB64 = url.searchParams.get('config') || '';
        var r = {};
        if (configB64) {
          try { r = JSON.parse(Buffer.from(configB64, 'base64').toString('utf8')); } catch (e) {}
        }
        const base = cs() || { version: 1, enabled: false, totalCap: 1, routes: [] };
        const next = {
          version: 3,
          enabled: r.enabled !== undefined ? (r.enabled === true) : (base ? base.enabled === true : true),
          totalCap: r.totalCap !== undefined ? r.totalCap : base.totalCap,
          totalCapAuto: r.totalCapAuto !== undefined ? (r.totalCapAuto === true) : (base ? base.totalCapAuto === true : false),
          queueMaxWaitSec: r.queueMaxWaitSec !== undefined ? r.queueMaxWaitSec : (typeof base.queueMaxWaitSec === 'number' ? base.queueMaxWaitSec : 300),
          queueMaxLen: r.queueMaxLen !== undefined ? r.queueMaxLen : (Number.isInteger(base.queueMaxLen) ? base.queueMaxLen : 20),
          routes: r.routes !== undefined ? r.routes : base.routes,
          autoSyncEnabled: r.autoSyncEnabled !== undefined ? (r.autoSyncEnabled === true) : (base ? (base.autoSyncEnabled === true) : false),
          autoSyncIntervalSec: r.autoSyncIntervalSec !== undefined ? r.autoSyncIntervalSec : (typeof base.autoSyncIntervalSec === 'number' ? base.autoSyncIntervalSec : 300),
          autoSyncFilterRemoved: r.autoSyncFilterRemoved !== undefined ? (r.autoSyncFilterRemoved === true) : (base ? (base.autoSyncFilterRemoved === true) : true),
          autoSyncAddNew: r.autoSyncAddNew !== undefined ? (r.autoSyncAddNew === true) : (base ? (base.autoSyncAddNew === true) : false)
        };
        const verr = validateConfig(next);
        if (verr) { send(res, 200, { ok: false, error: 'invalid config: ' + verr }); return; }
        try {
          await writeConfig(next); // JSON mirror (persistence / back-compat)
          entrySynced = true;
          // Standard mechanism: write the plugin's own configurable entry so the
          // Settings GUI and cordis.yml view stay in sync (volatile = live).
          if (settings) {
            await settings.update(name, {
              enabled: next.enabled === true,
              totalCap: next.totalCap,
              totalCapAuto: next.totalCapAuto === true,
              queueMaxWaitSec: next.queueMaxWaitSec,
              queueMaxLen: next.queueMaxLen,
              routes: next.routes,
              autoSyncEnabled: next.autoSyncEnabled === true,
              autoSyncIntervalSec: next.autoSyncIntervalSec,
              autoSyncFilterRemoved: next.autoSyncFilterRemoved !== false,
              autoSyncAddNew: next.autoSyncAddNew === true
            }).catch(function (e) { log('pool: settings entry update failed: ' + e); });
          }
          adopt(next, { namespace: true });
          if (!enabled) flushQueue('disabled while request was waiting in the queue.');
          // Propagate the new allowedModels to all live, agent-available, non-archived
          // sessions so pool changes take effect immediately without a restart.
          var syncAllowedModels = (next.routes || [])
            .filter(function (r) { return r && r.cap > 0 && r.provider && r.model; })
            .map(function (r) { return { provider: r.provider, model: r.model }; });
          var syncResult = { synced: 0, skipped: 0, errors: 0 };
          if (syncAllowedModels.length > 0) {
            try {
              syncResult = await syncAllSessions(syncAllowedModels);
            } catch (e) {
              log('pool: sync-all failed: ' + (e && e.message ? e.message : String(e)));
            }
          }
          var payload = statusPayload();
          payload.sync = syncResult;
          send(res, 200, { ok: true, status: payload });
        } catch (e) {
          send(res, 200, { ok: false, error: 'write failed: ' + (e && e.message ? e.message : String(e)) });
        }
      }
    });
  }

  // ---- register everything via scoped inject ----

  ctx.inject(['settings'], (scope) => {
    settings = scope.settings;
  });

  ctx.inject(['agents'], (scope) => {
    agents = scope.agents;
  });

  ctx.inject(['sessions'], (scope) => {
    sessions = scope.sessions;
  });

  ctx.inject(['workspaceRegistry'], (scope) => {
    workspaceRegistry = scope.workspaceRegistry;
  });

  ctx.inject(['sessionProjections'], (scope) => {
    sessionProjections = scope.sessionProjections;
    // Patch the subagentModelSelectionPolicy projection to be last-write-wins instead of
    // first-write-wins. DSH core's apply() ignores events once policy !== null, which means
    // appending a new policy event to an existing session has no effect — and on session
    // reload from disk, the projection replays the OLD event and the stale policy returns.
    // By replacing apply() with last-write-wins, appending a new event updates the cell
    // immediately AND on reload the latest event wins. This makes syncAllSessions durable.
    try {
      const reg = sessionProjections.registrations && sessionProjections.registrations.get('subagentModelSelectionPolicy');
      if (reg && reg.def && typeof reg.def.apply === 'function') {
        reg.def.apply = function (policy, event) {
          if (event.type !== 'subagent/model-selection-policy') return policy;
          const am = event.data && event.data.allowedModels;
          if (!Array.isArray(am) || am.length === 0) return policy;
          return am.map(function (r) { return { provider: r.provider, model: r.model }; });
        };
        log('pool: patched subagentModelSelectionPolicy projection to last-write-wins');
      }
    } catch (e) {
      log('pool: projection patch failed: ' + e);
    }
  });

  ctx.inject(['systemPrompt'], (scope) => {
    systemPrompt = scope.systemPrompt;
  });

  ctx.inject(['agentDefaultModel'], (scope) => {
    agentDefaultModel = scope.agentDefaultModel;
  });

  ctx.inject(['llm'], (scope) => {
    llm = scope.llm;
  });

  ctx.inject(['timer'], (scope) => {
    timer = scope.timer;
  });

  ctx.inject(['profiles'], (scope) => {
    profiles = scope.profiles;
  });

  ctx.inject(['webServer'], (scope) => {
    webServer = scope.webServer;
    try {
      registerRoutes(scope);
    } catch (error) {
      log('pool: route registration failed: ' + error);
    }
  });

  // NOTE: this plugin now declares `export const Config` above, which makes its
  // loader entry (`subagent-pool`) a configurable plugin entry. The pool writes
  // it via settings.update('subagent-pool', …) on boot (migrating the persisted
  // subagent_pool_config.json) and on every /configure save. Config is stored
  // at profile-level: <profile>/config/subagent-pool-config.json with legacy
  // fallback to plugin directory for backwards compatibility.

  registerEffects();
  boot().then(function () {
    // After boot, sync all live sessions so a DSH restart (which reloads sessions
    // from disk with their old projection cells) picks up the current pool routes
    // automatically — no manual resync needed.
    try {
      if (!enabled || !cs()) return;
      var am = (cs().routes || [])
        .filter(function (r) { return r && r.cap > 0 && r.provider && r.model; })
        .map(function (r) { return { provider: r.provider, model: r.model }; });
      if (am.length > 0) {
        syncAllSessions(am).then(function (r) {
          if (r && (r.synced > 0 || r.errors > 0)) log('pool: startup sync — synced ' + r.synced + ', skipped ' + r.skipped + ', errors ' + r.errors);
        }).catch(function (e) { log('pool: startup sync failed: ' + e); });
      }
    } catch (e) {}
  }).catch(function (e) { log('pool: boot failed: ' + e); });
}
