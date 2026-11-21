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
 return {fresh:fresh.join('\n').trim(),ambiguous,reason:ambiguous?'ambiguous_prose_requires_review':null};
}
export const stripQuotedText=value=>analyzeActivationText(value).fresh;
export const canonicalActivationText=value=>stripQuotedText(value).replace(/\s+/gu,' ').trim();
