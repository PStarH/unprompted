/** Shared parsing for scripted OpenAI / Pi tool-loop fixtures. */

export function lastScriptedToolResult(messages) {
  return (messages || []).filter(message => message && ['tool', 'toolResult'].includes(message.role)).at(-1);
}

export function scriptedToolResultText(message) {
  if (!message) return undefined;
  const { content } = message;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return part == null ? '' : JSON.stringify(part);
    }).join('') || undefined;
  }
  if (content != null) return JSON.stringify(content);
  return undefined;
}

export function parseScriptedToolResult(message) {
  const text = scriptedToolResultText(message);
  if (text == null || text === '') return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}
