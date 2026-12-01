/**
 * Compose the body of a prepared reply.
 *
 * A recipient reads this text. It must therefore carry the verified findings
 * themselves — the values found in the source document — not the internal
 * acceptance labels used to decide whether the work is ready. Criterion labels
 * stay available to the interface through `satisfiedCriteria`; they are an
 * internal accounting of what was checked, not the message.
 */

/** Excerpts are the source text. Long ones are trimmed to a readable line. */
const MAX_LINE = 220;

const collapse = value => String(value ?? '').replace(/\s+/g, ' ').trim();

/**
 * Keep the distinctive part of an excerpt: a "Label: value" line reads best as
 * "Label — value", and a bare value stands on its own.
 */
function asSentence(excerpt) {
  const text = collapse(excerpt);
  if (!text) return null;
  if (text.length <= MAX_LINE) return text;
  const cut = text.slice(0, MAX_LINE);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > MAX_LINE * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[,;:.]$/, '')}…`;
}

/**
 * Two criteria can quote the same source line: a built-in probe and a
 * model-derived requirement may both be satisfied by one figure. The reply
 * states each fact once.
 */
export function uniqueFindings(criteria) {
  const seen = new Set();
  const findings = [];
  for (const criterion of criteria) {
    if (criterion.status !== 'satisfied') continue;
    for (const evidence of criterion.evidence || []) {
      const value = asSentence(evidence.excerpt || evidence.detail);
      if (!value) continue;
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({ criterionId: criterion.id, label: criterion.label, value });
    }
  }
  return findings;
}

/**
 * A finding that only names a section ("Run date: 2026-10-16") reads better as
 * a line of its own. A finding that repeats the subject ("Northstar proposal")
 * is redundant with the opening sentence and is dropped.
 */
function isDistinctFromSubject(value, subject) {
  if (!subject) return true;
  const subjectWords = new Set(collapse(subject).toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length > 2));
  const valueWords = collapse(value).toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length > 2);
  if (!valueWords.length) return false;
  const distinct = valueWords.filter(word => !subjectWords.has(word));
  return distinct.length > 0;
}

/**
 * Build the reply body.
 *
 * The opening states what happened and why it is current. The findings then
 * carry the actual values. The source link closes the message so the recipient
 * can check every claim.
 */
export function composeReplyBody({ subjectEntity, deliverable, findings, runDate, freshnessStatus, documentUrl, simulationOnly, recipientName }) {
  const lines = ['Hi,', ''];
  lines.push(
    freshnessStatus === 'verified' && runDate
      ? `The ${subjectEntity} ${deliverable} now contains the latest results, from the ${runDate} run.`
      : runDate
        ? `The ${subjectEntity} ${deliverable} now contains the results from the ${runDate} run.`
        : `The ${subjectEntity} ${deliverable} has been updated as requested.`
  );
  const stated = findings.filter(finding => isDistinctFromSubject(finding.value, subjectEntity));
  if (stated.length) {
    lines.push('', 'Here is what it reports:');
    for (const finding of stated) lines.push(`- ${finding.value}`);
  }
  lines.push('', 'The revised document is here:', '', documentUrl);
  if (simulationOnly) {
    lines.push('', '(This is a local simulation link; it is not reachable from outside this machine.)');
  }
  lines.push('', 'Best,', recipientName);
  return lines.join('\n');
}
