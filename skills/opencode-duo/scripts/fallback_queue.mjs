/**
 * fallback_queue.mjs — Shared 9-model fallback queue with atomic reservation across parallel lanes.
 * Guarantees no two agents ever hold the same model simultaneously and records full allocation history.
 * Zero runtime dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { acquireAtomicLock, readJsonSafe, sleep, writeJsonAtomic } from './utils.mjs';

export const DEFAULT_AGENT_PRIMARIES = Object.freeze({
  'agent-01': 'opencode/deepseek-v4.1-flash-free',
  'agent-02': 'opencode/mimo-v2.6-flash-free',
});

export const DEFAULT_PRIMARY_COOLDOWN_MS = 10 * 60 * 1000;
const HARD_UNAVAILABLE_CATEGORIES = new Set(['MODEL_UNAVAILABLE']);
const MAX_REGISTRY_HISTORY = 200;

function pushRegistryHistory(registry, entry) {
  if (!Array.isArray(registry.history)) registry.history = [];
  registry.history.push(entry);
  if (registry.history.length > MAX_REGISTRY_HISTORY) {
    registry.history = registry.history.slice(-MAX_REGISTRY_HISTORY);
  }
}

function parseElapsedMs(isoTs) {
  if (!isoTs) return Infinity;
  const ms = Date.parse(isoTs);
  if (!Number.isFinite(ms)) return Infinity;
  const elapsed = Date.now() - ms;
  return elapsed < 0 ? 0 : elapsed;
}

export const SHARED_FALLBACK_QUEUE = Object.freeze([
  Object.freeze({ label: 'Hy4 Flash', id: 'opencode/hy4-flash-free', aliases: ['hy4-flash', 'hy4-flash-free'] }),
  Object.freeze({ label: 'Big Pickle', id: 'opencode/big-pickle', aliases: ['big-pickle'] }),
  Object.freeze({ label: 'Flint 1.1', id: 'opencode/flint-v1.1-free', aliases: ['flint-1.1', 'flint-v1.1-free'] }),
  Object.freeze({ label: 'Nemotron 3.5 Super VL', id: 'opencode/nemotron-3.5-super-vl-free', aliases: ['nemotron-3.5-super-vl', 'nemotron-3.5-super-vl-free'] }),
  Object.freeze({ label: 'Muse Ember 1.1', id: 'opencode/muse-ember-1.1-free', aliases: ['muse-ember-1.1', 'muse-ember-1.1-free'] }),
  Object.freeze({ label: 'Nemotron 3.5 Lightning', id: 'opencode/nemotron-3.5-lightning-free', aliases: ['nemotron-3.5-lightning', 'nemotron-3.5-lightning-free'] }),
  Object.freeze({ label: 'SubQ Savant 1.4', id: 'opencode/subq-savant-1.4-free', aliases: ['subq-savant-1.4', 'subq-savant-1.4-free'] }),
  Object.freeze({ label: 'Iceman', id: 'opencode/iceman-free', aliases: ['iceman', 'iceman-free'] }),
  Object.freeze({ label: 'Tidepool Alpha', id: 'opencode/tidepool-alpha', aliases: ['tidepool-alpha', 'tidepool-alpha-free', 'opencode/tidepool-alpha-free'] }),
]);

function registryPathOf(taskDir) {
  return path.join(taskDir, 'runner', 'model-registry.json');
}

function registryLockPathOf(taskDir) {
  return path.join(taskDir, 'runner', 'model-registry.lock');
}

export async function withRegistryLock(taskDir, fn, maxWaitMs = 5000) {
  const lockPath = registryLockPathOf(taskDir);
  const deadline = Date.now() + (Number.isFinite(maxWaitMs) && maxWaitMs >= 0 ? maxWaitMs : 5000);
  let lock = null;

  // Poll acquireAtomicLock with maxWaitMs: 0 so async Promise.all callers yield the event loop.
  while (!lock) {
    const attempt = acquireAtomicLock(
      lockPath,
      { scope: 'model-registry' },
      { staleGraceMs: 5000, maxWaitMs: 0 }
    );
    if (attempt.acquired) {
      lock = attempt;
      break;
    }
    if (Date.now() >= deadline) {
      throw new Error(attempt.error || `Timed out acquiring model registry lock (${lockPath})`);
    }
    await sleep(20);
  }

  try {
    return await fn();
  } finally {
    lock.release();
  }
}

function matchModelId(entry, availableSet, lowerMap) {
  if (availableSet.has(entry.id)) return entry.id;
  for (const alias of entry.aliases || []) {
    const low = alias.toLowerCase();
    if (lowerMap.has(low)) return lowerMap.get(low);
    const withPrefix = `opencode/${low}`;
    if (lowerMap.has(withPrefix)) return lowerMap.get(withPrefix);
  }
  return null;
}

export function resolveAvailableModels(availableModelsList = [], primaries = DEFAULT_AGENT_PRIMARIES) {
  const list = Array.isArray(availableModelsList)
    ? availableModelsList.map((m) => String(m || '').trim()).filter(Boolean)
    : [];
  const availableSet = new Set(list);
  const lowerMap = new Map(list.map((m) => [m.toLowerCase(), m]));

  const primary1 = primaries?.['agent-01'] || DEFAULT_AGENT_PRIMARIES['agent-01'];
  const primary2 = primaries?.['agent-02'] || DEFAULT_AGENT_PRIMARIES['agent-02'];

  const resolvedPrimaries = {
    'agent-01': {
      model: primary1,
      available: availableSet.has(primary1) || lowerMap.has(primary1.toLowerCase()),
      resolved_id: lowerMap.get(primary1.toLowerCase()) || null,
    },
    'agent-02': {
      model: primary2,
      available: availableSet.has(primary2) || lowerMap.has(primary2.toLowerCase()),
      resolved_id: lowerMap.get(primary2.toLowerCase()) || null,
    },
  };

  const queue = SHARED_FALLBACK_QUEUE.map((entry, idx) => {
    const resolved = matchModelId(entry, availableSet, lowerMap);
    return {
      index: idx + 1,
      label: entry.label,
      id: entry.id,
      resolved_id: resolved,
      available: Boolean(resolved),
      policy_note: resolved ? 'verified_in_cli' : 'unavailable_in_cli',
    };
  });

  const usableSet = new Set();
  for (const p of Object.values(resolvedPrimaries)) {
    if (p.available && p.resolved_id) usableSet.add(p.resolved_id);
  }
  for (const q of queue) {
    if (q.available && q.resolved_id) usableSet.add(q.resolved_id);
  }

  const p1 = resolvedPrimaries['agent-01'];
  const p2 = resolvedPrimaries['agent-02'];
  const distinctPrimaries = Boolean(
    p1.available && p2.available && p1.resolved_id && p2.resolved_id && p1.resolved_id !== p2.resolved_id
  );
  const fallbackAvailableCount = queue.filter((q) => q.available).length;
  const fallbackUnavailableCount = queue.filter((q) => !q.available).length;

  return {
    primaries: resolvedPrimaries,
    distinct_primaries: distinctPrimaries,
    fallback_available_count: fallbackAvailableCount,
    fallback_unavailable_count: fallbackUnavailableCount,
    queue,
    total_usable_distinct: usableSet.size,
  };
}

export function initModelRegistry(taskDir, { primaries = DEFAULT_AGENT_PRIMARIES, availableModelsList = [], singleLane = false } = {}) {
  const resolved = resolveAvailableModels(availableModelsList, primaries);
  const now = new Date().toISOString();
  const allocatedSet = new Set();
  const targetLanes = singleLane ? ['agent-01'] : ['agent-01', 'agent-02'];

  if (singleLane) {
    const p1 = resolved.primaries['agent-01'];
    if (!p1?.available || !p1.resolved_id) {
      return {
        ok: false,
        error: 'PRIMARY_MODELS_NOT_READY',
        message: `Primary model for explicit single-lane mode must be available (agent-01=${p1?.model} available=${Boolean(p1?.available)}).`,
        resolved,
      };
    }
  } else if (!resolved.distinct_primaries) {
    const p1 = resolved.primaries['agent-01'];
    const p2 = resolved.primaries['agent-02'];
    return {
      ok: false,
      error: 'PRIMARY_MODELS_NOT_READY',
      message: `Both primary models must be available and distinct for dual-lane swarm (agent-01=${p1.model} available=${p1.available}, agent-02=${p2.model} available=${p2.available}).`,
      resolved,
    };
  }

  const queueEntries = resolved.queue.map((q) => ({
    index: q.index,
    label: q.label,
    id: q.resolved_id || q.id,
    canonical_id: q.id,
    available: q.available,
    status: q.available ? 'AVAILABLE' : 'UNAVAILABLE',
    owner: null,
    last_reason: q.available ? null : 'Not listed by `opencode models`',
    updated_at: now,
  }));

  const agents = {};
  const history = [];

  for (const agentId of targetLanes) {
    const pInfo = resolved.primaries[agentId];
    const pId = pInfo.resolved_id || pInfo.model;
    allocatedSet.add(pId);
    agents[agentId] = {
      primary_model: pId,
      active_model: pId,
      used_fallback: false,
      status: 'ACTIVE',
      history: [{ model: pId, role: 'primary', status: 'ALLOCATED', at: now }],
    };
    history.push({ agent_id: agentId, model: pId, event: 'PRIMARY_ALLOCATED', at: now });
  }

  const registry = {
    version: 1,
    mode: singleLane ? 'single' : 'dual',
    updated_at: now,
    primaries: singleLane
      ? { 'agent-01': agents['agent-01'].primary_model }
      : {
          'agent-01': agents['agent-01'].primary_model,
          'agent-02': agents['agent-02'].primary_model,
        },
    agents,
    cooldowns: {},
    queue: queueEntries,
    history,
  };

  writeJsonAtomic(registryPathOf(taskDir), registry);
  return { ok: true, registry, resolved };
}

export function readModelRegistry(taskDir) {
  return readJsonSafe(registryPathOf(taskDir));
}

export async function reserveNextFallbackModel(taskDir, agentId, { failedModel, failureCategory, failureReason }) {
  return withRegistryLock(taskDir, async () => {
    const regPath = registryPathOf(taskDir);
    const registry = readJsonSafe(regPath);
    if (!registry) {
      throw new Error(`Model registry missing at ${regPath}`);
    }

    const now = new Date().toISOString();
    const agent = registry.agents?.[agentId];
    if (!agent) {
      throw new Error(`Unknown agentId in model registry: ${agentId}`);
    }

    const primarySet = new Set([
      registry.primaries?.['agent-01'],
      registry.primaries?.['agent-02'],
    ].filter(Boolean));
    const heldByOther = new Set();
    for (const [otherId, info] of Object.entries(registry.agents || {})) {
      if (otherId !== agentId && info?.active_model) {
        heldByOther.add(info.active_model);
      }
    }

    // Release stale ACTIVE queue entry if failedModel is missing or mismatches agent.active_model.
    const previousActive = agent.active_model;
    if (previousActive && previousActive !== failedModel) {
      const staleQ = registry.queue.find(
        (q) => (q.id === previousActive || q.canonical_id === previousActive) && q.owner === agentId && q.status === 'ACTIVE'
      );
      if (staleQ) {
        staleQ.status = 'AVAILABLE';
        staleQ.owner = null;
        staleQ.last_reason = failedModel
          ? `Released stale ACTIVE allocation (mismatched failedModel ${failedModel})`
          : 'Released stale ACTIVE allocation (missing failedModel)';
        staleQ.updated_at = now;
      }
    }

    // Mark failed model in queue, cooldown map, & agent history.
    registry.cooldowns = registry.cooldowns && typeof registry.cooldowns === 'object' ? registry.cooldowns : {};
    if (failedModel) {
      const isHard = HARD_UNAVAILABLE_CATEGORIES.has(String(failureCategory || '').toUpperCase());
      registry.cooldowns[failedModel] = {
        failed_at: now,
        category: failureCategory || 'ERROR',
        reason: String(failureReason || '-').slice(0, 200),
        hard: isHard,
      };
      const qFailed = registry.queue.find((q) => q.id === failedModel || q.canonical_id === failedModel);
      if (qFailed) {
        qFailed.status = isHard ? 'UNAVAILABLE_HARD' : 'COOLDOWN_TEMP';
        qFailed.failed_at = now;
        qFailed.owner = agentId;
        qFailed.last_reason = `${failureCategory || 'ERROR'}: ${failureReason || '-'}`.slice(0, 240);
        qFailed.updated_at = now;
      }
      agent.history.push({
        model: failedModel,
        status: 'FAILED',
        category: failureCategory || null,
        reason: failureReason || null,
        at: now,
      });
    }

    const nextCandidate = registry.queue.find(
      (q) =>
        q.status === 'AVAILABLE' &&
        q.available &&
        q.id !== previousActive &&
        !primarySet.has(q.id) &&
        !heldByOther.has(q.id)
    );

    if (!nextCandidate) {
      agent.status = 'QUEUE_EXHAUSTED';
      pushRegistryHistory(registry, {
        agent_id: agentId,
        event: 'QUEUE_EXHAUSTED',
        failed_model: failedModel || null,
        category: failureCategory || null,
        at: now,
      });
      registry.updated_at = now;
      writeJsonAtomic(regPath, registry);
      return { ok: false, exhausted: true, registry };
    }

    nextCandidate.status = 'ACTIVE';
    nextCandidate.owner = agentId;
    nextCandidate.last_reason = `Reserved for ${agentId} after ${failedModel || previousActive || 'unknown'} (${failureCategory || 'ERROR'})`;
    nextCandidate.updated_at = now;

    agent.active_model = nextCandidate.id;
    agent.used_fallback = true;
    agent.status = 'ACTIVE';
    agent.history.push({
      model: nextCandidate.id,
      role: 'fallback',
      status: 'ALLOCATED',
      reason: `${failureCategory || 'ERROR'} on ${failedModel || previousActive || 'unknown'}`,
      at: now,
    });
    pushRegistryHistory(registry, {
      agent_id: agentId,
      from: failedModel || null,
      to: nextCandidate.id,
      label: nextCandidate.label,
      event: 'FALLBACK_RESERVED',
      category: failureCategory || null,
      reason: failureReason || null,
      at: now,
    });
    registry.updated_at = now;
    writeJsonAtomic(regPath, registry);

    return {
      ok: true,
      exhausted: false,
      model: nextCandidate.id,
      label: nextCandidate.label,
      registry,
    };
  });
}

export async function resetModelsForNewIteration(taskDir, agentIds = ['agent-01', 'agent-02'], availableModelsList = null, options = {}) {
  return withRegistryLock(taskDir, async () => {
    const regPath = registryPathOf(taskDir);
    const registry = readJsonSafe(regPath);
    if (!registry) return null;

    const now = new Date().toISOString();
    const availSet = Array.isArray(availableModelsList) ? new Set(availableModelsList) : null;
    const keepActiveModel = Boolean(options.keepActiveModel);
    const forceHardReset = Boolean(options.forceHardReset || options.force);
    const cooldownMs = Number.isFinite(Number(options.cooldownMs)) && Number(options.cooldownMs) >= 0
      ? Number(options.cooldownMs)
      : DEFAULT_PRIMARY_COOLDOWN_MS;
    registry.cooldowns = registry.cooldowns && typeof registry.cooldowns === 'object' ? registry.cooldowns : {};
    const heldByActive = new Set(
      Object.values(registry.agents || {})
        .filter((a) => a && a.status === 'ACTIVE' && a.active_model)
        .map((a) => a.active_model)
    );
    // Recover COOLDOWN_TEMP queue entries once cooldown expires; UNAVAILABLE_HARD stays disabled unless forced.
    for (const q of registry.queue || []) {
      if (q.status === 'UNAVAILABLE_HARD') {
        if (forceHardReset && q.available && !heldByActive.has(q.id)) {
          q.status = 'AVAILABLE';
          q.owner = null;
          q.last_reason = 'Hard-unavailable status cleared by explicit force reset';
          q.updated_at = now;
        }
        continue;
      }
      if (q.status !== 'COOLDOWN_TEMP' || !q.available || heldByActive.has(q.id)) continue;
      const elapsed = parseElapsedMs(q.failed_at);
      if (cooldownMs === 0 || elapsed >= cooldownMs) {
        q.status = 'AVAILABLE';
        q.owner = null;
        q.last_reason = 'Temporary cooldown expired — returned to queue for new iteration';
        q.updated_at = now;
      }
    }

    for (const agentId of agentIds) {
      const agent = registry.agents?.[agentId];
      if (!agent) continue;

      const primary = agent.primary_model;
      const cd = registry.cooldowns?.[primary];
      const isHardPrimary = Boolean(
        cd?.hard || HARD_UNAVAILABLE_CATEGORIES.has(String(cd?.category || '').toUpperCase())
      );
      const cdMsElapsed = parseElapsedMs(cd?.failed_at);
      const inCooldown = cooldownMs > 0 && Number.isFinite(cdMsElapsed) && cdMsElapsed >= 0 && cdMsElapsed < cooldownMs;

      if (keepActiveModel && agent.active_model && agent.status === 'ACTIVE') {
        if (agent.active_model === primary && (isHardPrimary || inCooldown) && !forceHardReset) {
          agent.history.push({
            model: agent.active_model,
            role: 'primary',
            status: isHardPrimary ? 'PRIMARY_UNAVAILABLE_HARD' : 'PRIMARY_IN_COOLDOWN',
            reason: isHardPrimary
              ? `Primary ${primary} is hard-unavailable (${cd?.category || 'MODEL_UNAVAILABLE'})`
              : `Primary ${primary} is in cooldown (${Math.round(cdMsElapsed / 1000)}s elapsed)`,
            at: now,
          });
          pushRegistryHistory(registry, {
            agent_id: agentId,
            primary_model: primary,
            active_model: agent.active_model,
            event: isHardPrimary ? 'PRIMARY_UNAVAILABLE_HARD_SKIPPED' : 'PRIMARY_IN_COOLDOWN_SKIPPED',
            at: now,
          });
          continue;
        }
        agent.history.push({
          model: agent.active_model,
          role: agent.used_fallback ? 'fallback' : 'primary',
          status: 'ITERATION_KEEP_ACTIVE',
          at: now,
        });
        pushRegistryHistory(registry, {
          agent_id: agentId,
          model: agent.active_model,
          event: 'ITERATION_KEEP_ACTIVE_MODEL',
          at: now,
        });
        continue;
      }

      if (isHardPrimary && !forceHardReset) {
        agent.history.push({
          model: agent.active_model,
          role: agent.used_fallback ? 'fallback' : 'primary',
          status: 'PRIMARY_UNAVAILABLE_HARD',
          reason: `Primary ${primary} is hard-unavailable (${cd?.category || 'MODEL_UNAVAILABLE'}); skipping reset`,
          at: now,
        });
        pushRegistryHistory(registry, {
          agent_id: agentId,
          primary_model: primary,
          active_model: agent.active_model,
          event: 'PRIMARY_UNAVAILABLE_HARD_SKIPPED',
          at: now,
        });
        continue;
      }

      if (inCooldown && !forceHardReset) {
        agent.history.push({
          model: agent.active_model,
          role: agent.used_fallback ? 'fallback' : 'primary',
          status: 'PRIMARY_IN_COOLDOWN',
          reason: `Primary ${primary} failed ${Math.round(cdMsElapsed / 1000)}s ago (${cd?.category || 'ERROR'}); respecting cooldown`,
          at: now,
        });
        pushRegistryHistory(registry, {
          agent_id: agentId,
          primary_model: primary,
          active_model: agent.active_model,
          event: 'PRIMARY_IN_COOLDOWN_KEPT_FALLBACK',
          cooldown_remaining_sec: Math.max(0, Math.ceil((cooldownMs - cdMsElapsed) / 1000)),
          at: now,
        });
        continue;
      }

      const primaryAvailable = !availSet || availSet.has(primary);
      if (!primaryAvailable) continue;

      if (forceHardReset && isHardPrimary && registry.cooldowns[primary]) {
        delete registry.cooldowns[primary];
      }

      // Release previously active queue model back to AVAILABLE if it was not exhausted.
      if (agent.active_model && agent.active_model !== primary) {
        const prevQ = registry.queue.find((q) => q.id === agent.active_model);
        if (prevQ && prevQ.owner === agentId && prevQ.status === 'ACTIVE') {
          prevQ.status = 'AVAILABLE';
          prevQ.owner = null;
          prevQ.last_reason = 'Released for new iteration (primary recovery check)';
          prevQ.updated_at = now;
        }
      }

      agent.active_model = primary;
      agent.used_fallback = false;
      agent.status = 'ACTIVE';
      agent.history.push({ model: primary, role: 'primary', status: 'ITERATION_RESET', at: now });
      pushRegistryHistory(registry, { agent_id: agentId, model: primary, event: 'ITERATION_RESET_TO_PRIMARY', at: now });
    }

    registry.updated_at = now;
    writeJsonAtomic(regPath, registry);
    return registry;
  });
}
