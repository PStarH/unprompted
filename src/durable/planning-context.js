// Shared selection for both harnesses and the UI. Whole instructions are
// admitted or deferred; truncation must not remove exceptions or conditions.
// Constraint-first ordering ensures mandatory global policies, retractions,
// and active non-advisory experiences are admitted before ordinary background
// memories so budget pressure never silently evicts governing rules.
const CONSTRAINT_MEMORY_KINDS = new Set(['policy', 'constraint', 'preference', 'retraction', 'rule']);

function isMandatoryMemory(item) {
  return item?.scopeType === 'global' || CONSTRAINT_MEMORY_KINDS.has(item?.memoryKind);
}

export function planningContextManifest(context, { taskId = null, inputVersion = null, privacyEpoch = null, guidance = null, budgetChars = 4000 } = {}) {
  const arbitration = context.arbitration || {};
  const conflicts = arbitration.conflicts || [];
  const permitted = new Set([...(arbitration.decisions || []).map(item => item.record.id), ...(arbitration.advisory || []).map(item => item.id)]);
  const conflicting = new Set(conflicts.flatMap(item => item.ids));
  const experiences = (context.experiences || []).filter(item => permitted.has(item.id) && !conflicting.has(item.id));
  const overridden = (context.experiences || []).filter(item => !permitted.has(item.id) && !conflicting.has(item.id)).map(item => ({ id: item.id, kind: 'experience', reason: 'overridden' }));

  const mappedMemories = (context.memories || []).map(item => ({
    id: item.id, kind: 'memory', text: item.content, scopeType: item.scopeType, scopeKey: item.scopeKey,
    sourceKind: item.sourceKind, sourceId: item.sourceId, version: item.version,
    expectedVersion: item.expectedVersion ?? item.version, memoryKind: item.memoryKind
  }));
  const mappedExperiences = experiences.map(item => ({
    id: item.id, kind: 'experience', experienceKind: item.kind, status: item.status,
    instruction: item.instruction_text, advisoryOnly: item.advisoryOnly
  }));

  // Partition into strict priority tiers while preserving relative order inside each tier:
  // Tier 1: mandatory non-advisory experiences & global/policy/constraint memories
  // Tier 2: advisory experiences
  // Tier 3: ordinary background memories
  const mandatoryItems = [
    ...mappedExperiences.filter(item => !item.advisoryOnly),
    ...mappedMemories.filter(isMandatoryMemory)
  ];
  const advisoryItems = mappedExperiences.filter(item => Boolean(item.advisoryOnly));
  const ordinaryItems = mappedMemories.filter(item => !isMandatoryMemory(item));

  const selected = [], deferred = [];
  let used = 0;
  let mandatoryConstraintsDeferred = false;
  const choose = (item, mandatory = false) => {
    const size = JSON.stringify(item).length;
    if (used + size <= budgetChars) {
      selected.push(item);
      used += size;
    } else {
      if (mandatory) mandatoryConstraintsDeferred = true;
      deferred.push({ id: item.id, kind: item.kind, reason: 'context_budget', readTool: 'read_context_item', mandatory });
    }
  };
  for (const item of mandatoryItems) choose(item, true);
  for (const item of advisoryItems) choose(item, false);
  for (const item of ordinaryItems) choose(item, false);

  return {
    taskId, inputVersion, contextVersion: context.version, privacyEpoch, selected, deferred, overridden, conflicts,
    selectionPolicy: 'constraint_first',
    mandatoryConstraintsDeferred,
    currentUserDirection: guidance ? { id: guidance.id, text: guidance.text, precedence: 'current_user' } : null,
    budget: { limitChars: budgetChars, usedChars: used },
    memory: selected.filter(item => item.kind === 'memory'),
    experiences: selected.filter(item => item.kind === 'experience'),
    relatedEvents: (context.events || []).slice(0, 2).map(event => ({
      id: event.id, type: event.type,
      text: String(event.payload?.body || event.payload?.content || event.payload?.title || '').slice(0, 200)
    }))
  };
}
