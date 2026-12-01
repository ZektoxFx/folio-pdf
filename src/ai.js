// AI tools: Claude reads the PDF directly (text + layout + images) and summarizes or translates it.
import { baseName, out, esc } from './lib.js';
import { htmlToPdf } from './tools.js';

const KEY = 'folio.anthropicKey';
const toBase64 = (file) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1]);
  r.onerror = () => rej(r.error);
  r.readAsDataURL(file);
});

async function askClaude(file, prompt, apiKey, ctx) {
  if (!apiKey) throw new Error('Enter your Anthropic API key. You can create one at console.anthropic.com.');
  localStorage.setItem(KEY, apiKey);
  if (file.size > 24 * 1024 * 1024) throw new Error('This PDF is too large for the AI tools (max about 24 MB). Compress or split it first.');
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  ctx.progress('Uploading the document to Claude…');
  try {
    const stream = client.beta.messages.stream({
      model: 'claude-opus-5-5',
      max_tokens: 64000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      messages: [{
        role: 'user',
        content: [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: await toBase64(file) } },
          { type: 'text', text: prompt },
        ],
      }],
    });
    let n = 0;
    stream.on('text', (t) => { n += t.length; ctx.progress(`Claude is writing… ${n.toLocaleString()} characters`); });
    const msg = await stream.finalMessage();
    if (msg.stop_reason === 'refusal') throw new Error('Claude declined to process this document.');
    const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    return { text, truncated: msg.stop_reason === 'max_tokens' };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error('That API key was rejected. Check it and try again.');
    if (e instanceof Anthropic.RateLimitError) throw new Error('Rate limit reached. Wait a minute and try again.');
    if (e instanceof Anthropic.BadRequestError) throw new Error(`Claude could not process this file: ${e.message}`);
    if (e instanceof Anthropic.APIConnectionError) throw new Error('Could not reach the Anthropic API. Check your connection.');
    throw e;
  }
}

// Minimal Markdown -> HTML: headings, lists, tables, bold/italic, paragraphs, page markers.
export function md(src) {
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/(^|\W)\*(?!\s)(.+?)\*(?=\W|$)/g, '$1<i>$2</i>');
  const lines = src.replace(/\r/g, '').split('\n');
  let html = '', list = null, para = [];
  const flushPara = () => { if (para.length) html += `<p>${para.map(inline).join('<br>')}</p>`; para = []; };
  const closeList = () => { if (list) html += `</${list}>`; list = null; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m;
    if ((m = l.match(/^\[\[PAGE (\d+)\]\]$/))) { flushPara(); closeList(); html += `<div class="${+m[1] > 1 ? 'pb ' : ''}page-mark">Page ${m[1]}</div>`; }
    else if ((m = l.match(/^(#{1,6})\s+(.*)/))) { flushPara(); closeList(); html += `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`; }
    else if ((m = l.match(/^\s*([-*•]|\d+[.)])\s+(.*)/))) {
      flushPara();
      const t = /\d/.test(m[1]) ? 'ol' : 'ul';
      if (list !== t) { closeList(); html += `<${t}>`; list = t; }
      html += `<li>${inline(m[2])}</li>`;
    } else if (/^\s*\|.*\|\s*$/.test(l)) {
      flushPara(); closeList();
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      i--;
      const cells = (r) => r.trim().slice(1, -1).split('|').map((c) => c.trim());
      const body = rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r));
      html += `<table>${body.map((r, k) => `<tr>${cells(r).map((c) => (k ? `<td>${inline(c)}</td>` : `<th>${inline(c)}</th>`)).join('')}</tr>`).join('')}</table>`;
    } else if (!l.trim()) { flushPara(); closeList(); }
    else { closeList(); para.push(l); }
  }
  flushPara(); closeList();
  return html;
}

const keyOpt = () => ({ key: 'apiKey', label: 'Anthropic API key', type: 'password', default: localStorage.getItem(KEY) || '', help: 'Kept only in this browser and sent straight to Anthropic, together with your PDF.' });
const LANGS = ['English', 'Indonesian', 'Malay', 'Spanish', 'French', 'German', 'Portuguese', 'Italian', 'Dutch', 'Arabic', 'Hindi', 'Chinese (Simplified)', 'Chinese (Traditional)', 'Japanese', 'Korean', 'Thai', 'Vietnamese', 'Turkish', 'Russian'].map((l) => [l, l]);

export const AI_TOOLS = [
  {
    id: 'summarize', name: 'AI Summarizer', cat: 'AI', glyph: 'SUM', desc: 'Get the key points of a long PDF in seconds, powered by Claude.', accept: '.pdf', ai: true,
    get options() {
      return [
        keyOpt(),
        { key: 'length', label: 'Summary length', type: 'select', options: [['short', 'Short (a few bullet points)'], ['medium', 'Medium'], ['detailed', 'Detailed (section by section)']], default: 'medium' },
        { key: 'lang', label: 'Write the summary in', type: 'select', options: [['same', 'The document\'s language'], ...LANGS], default: 'same' },
      ];
    },
    run: async ([f], o, ctx) => {
      const len = { short: '3-6 bullet points', medium: 'a one-paragraph overview followed by the key points as bullets', detailed: 'a one-paragraph overview, then a section-by-section summary with headings and bullets' }[o.length];
      const { text, truncated } = await askClaude(f, `Summarize this document as ${len}. Include key figures, dates, decisions and action items when present. ${o.lang === 'same' ? 'Write in the same language as the document.' : `Write in ${o.lang}.`} Use Markdown (headings with #, bullets with -). Output only the summary.`, o.apiKey, ctx);
      return { html: `<div class="ai-out">${md(text)}</div>`, files: [out(`${baseName(f.name)}-summary.md`, new Blob([text], { type: 'text/markdown' }))], note: truncated ? 'The summary hit the length limit and may be cut off.' : '' };
    },
  },
  {
    id: 'translate', name: 'Translate PDF', cat: 'AI', glyph: 'TRN', desc: 'Translate a whole PDF into another language, keeping headings, lists and tables.', accept: '.pdf', ai: true,
    get options() {
      return [keyOpt(), { key: 'lang', label: 'Translate to', type: 'select', options: LANGS, default: 'English' }];
    },
    run: async ([f], o, ctx) => {
      const { text, truncated } = await askClaude(f, `Translate the complete text of this document into ${o.lang}. Translate everything; do not summarize or skip anything. Keep the structure: headings as Markdown headings (#), lists as Markdown lists, tables as Markdown tables, and paragraphs separated by blank lines. Put a line [[PAGE n]] (with the original page number) before the content of each page. Output only the translation.`, o.apiKey, ctx);
      const html = md(text);
      ctx.progress('Building the translated PDF…');
      const pdf = await htmlToPdf(`<style>.doc-render{font:11pt/1.5 Arial,sans-serif}.doc-render .pb{page-break-before:always}.doc-render .page-mark{display:none}.doc-render table{border-collapse:collapse}.doc-render td,.doc-render th{border:1px solid #bbb;padding:3px 6px}</style>${html}`);
      const slug = o.lang.toLowerCase().replace(/\W+/g, '-');
      return {
        html: `<div class="ai-out">${html}</div>`,
        files: [out(`${baseName(f.name)}-${slug}.pdf`, pdf), out(`${baseName(f.name)}-${slug}.md`, new Blob([text], { type: 'text/markdown' }))],
        note: truncated ? 'The document was too long to translate in one go; the end may be missing. Split the PDF and translate the parts.' : '',
      };
    },
  },
];
