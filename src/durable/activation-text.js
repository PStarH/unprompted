// Conservative evidence canonicalization, not a permission or language-policy parser.
const FORMAT = /[\u200b-\u200d\ufeff\u2060]/gu;
const LIMIT = 131072;
export function normalizeActivationText(value) {
 return String(value ?? '').normalize('NFKC').replace(FORMAT, '').replace(/\r\n?/g, '\n');
}
function entities(text) {
 return text.replace(/&(?:#(x[0-9a-f]+|\d+)|(amp|lt|gt|quot|apos));/gi, (all, numeric, named) => {
  if (named) return ({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"})[named.toLowerCase()];
  const n = numeric[0].toLowerCase()==='x' ? parseInt(numeric.slice(1),16) : Number(numeric);
  return n>0 && n<=0x10ffff && !(n>=0xd800 && n<=0xdfff) ? String.fromCodePoint(n) : all;
 });
}
export function maskInlineQuotedSpans(text) {
  const input = String(text ?? '');
  const masked = input.replace(/["“”]([^"“”]{0,400})["“”]|['‘’]([^'‘’]{0,400})['‘’]/g, (all) => ' '.repeat(all.length));
  const remainder = masked.replace(/\s+/g, ' ').trim();
  // If quotes were the only operative content, keep the original so a current-turn
  // quoted instruction can still bind. Mixed quoted-history + fresh text is masked.
  if (remainder.length < 24) return input;
  return masked;
}

export function analyzeActivationText(value) {
 if(String(value??'').length>LIMIT)return {fresh:'',ambiguous:true,reason:'text_limit_requires_review'};
 const input = normalizeActivationText(value);
 if (input.length > LIMIT) return {fresh:'', ambiguous:true, reason:'text_limit_requires_review'};
 let text=normalizeActivationText(entities(input));
 if(/^\s*(?:BEGIN:VCALENDAR|Content-Type:\s*text\/calendar)\b/im.test(text))return {fresh:text,ambiguous:true,reason:'calendar_attachment_requires_review'};
 let depth=0, malformed=false;
 text=text.split(/(<[^>\n]{0,1000}>)/g).map(part=>{
  if(part.startsWith('<') && part.endsWith('>')) {
   const tag=part.match(/^<\s*(\/)?(blockquote|pre|code)\b/i);
   if(tag){depth+=tag[1]?-1:1;if(depth<0){malformed=true;depth=0;}return '\n';}
   return depth?'':/^<br\b|^<\/(?:p|div|tr)>/i.test(part)?'\n':' ';
  }
  return depth?'':part;
 }).join('');
 malformed ||= depth!==0;
 const lines=text.split('\n'), fresh=[];
 let fence=null, ambiguous=malformed;
 for(let i=0;i<lines.length;i++) {
  const line=lines[i];
  if (/^\s*(?:```|~~~)/.test(line)) { const marker=line.trim().slice(0,3);fence=fence===marker?null:marker;continue; }
  if(fence)continue;
  if(/`[^`\n]{1,1000}`/.test(line))ambiguous=true;
  if(/^\s*>/.test(line))continue;
  if(/^\s*(?:--\s*$|-----Original Message-----|Begin forwarded message:)/i.test(line))break;
  if(/^\s*On\s+.{1,500}/i.test(line)) {
   const header=lines.slice(i,i+4).join(' ');
   const end=header.search(/\bwrote:/i);
   if(end>=0 && end<=650 && /^\s*On\s+.{1,650}\bwrote:\s*$/i.test(header.slice(0,end+6)))break;
  }
  if(/^\s*在.{1,500}(?:写道|寫道)[:：]\s*$/u.test(line))break;
  if(/^\s*(?:confidential(?:ity)?|legal notice|disclaimer)\b/i.test(line))ambiguous=true;
  fresh.push(line);
 }
 if(fence)ambiguous=true;
 const freshText=fresh.join('\n').trim();
 if(!ambiguous && isQuotedConstraintCitation(freshText)) {
  return {fresh:freshText,ambiguous:true,reason:'quoted_example_requires_review'};
 }
 return {fresh:freshText,ambiguous,reason:ambiguous?'ambiguous_prose_requires_review':null};
}

// A cited example such as: The phrase "cancel delivery" is a documentation example.
// Quoted effect language without a fresh directive should be reviewed, not bound as a hold.
function isQuotedConstraintCitation(text) {
  const input = String(text ?? '');
  const quotes = [];
  const masked = input.replace(/["“”]([^"“”]{0,400})["“”]|['‘’]([^'‘’]{0,400})['‘’]/g, (all, d, s) => {
    quotes.push(d ?? s ?? '');
    return ' '.repeat(all.length);
  });
  if (!quotes.length) return false;
  const quotedEffect = /(?:\bcancel(?:led|ed|ing)?\b|\bhold\b|\bpause(?:d)?\b|do\s+not\s+send|don't\s+send|取消|暂停)/iu;
  if (!quotes.some((q) => quotedEffect.test(q))) return false;
  const remainder = masked.replace(/\s+/g, ' ').trim();
  return /(?:\b(?:the\s+)?phrase\b|\bis\s+an?\s+(?:documentation\s+)?example\b|\bdocumentation example\b|\bas an example\b)/iu.test(remainder);
}
export const stripQuotedText=value=>analyzeActivationText(value).fresh;
export const canonicalActivationText=value=>stripQuotedText(value).replace(/\s+/gu,' ').trim();
