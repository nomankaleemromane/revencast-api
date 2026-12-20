/**
 * Rich-text email bodies from the admin editor.
 *
 * A rich body is HTML that starts with RICH_MARKER. It is never sent as written: renderRich()
 * rebuilds it tag by tag from an allowlist, drops everything else (scripts, iframes, forms,
 * event handlers, javascript: links...), and puts email-safe inline styles on what remains,
 * because Gmail and Outlook ignore <style> blocks and most CSS.
 *
 * Two kinds of content:
 *   - Editor content: headings, paragraphs, bold/italic/underline/strike, text colour,
 *     highlight, font size, alignment, lists, quotes, links, buttons, images, rules.
 *   - HTML blocks (<div data-rc-raw="1">...</div>): custom HTML. A wider set of tags and CSS
 *     is kept (tables, cells, borders, padding...), but the same dangerous things are removed.
 *
 * Placeholders ({name} {idea} {country} {credits}) are filled in text only, escaped, so a
 * recipient's data can never become markup or a link.
 */

const RICH_MARKER = '<!--rich-->';
const isRichBody = (body) => String(body || '').trimStart().startsWith(RICH_MARKER);

const COLORS = { text: '#1f2937', muted: '#6b7280', link: '#1d4ed8', line: '#e5e7eb', quote: '#d1d5db' };

const VOID = new Set(['br', 'hr', 'img', 'col']);
/** Removed together with everything inside them. */
const DROP_WITH_CONTENT = new Set(['script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'noscript', 'template', 'svg', 'math', 'video', 'audio', 'canvas', 'select', 'textarea', 'button', 'head', 'title', 'xml']);

const RICH_TAGS = new Set(['p', 'div', 'br', 'h1', 'h2', 'h3', 'h4', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'span', 'font', 'mark', 'a', 'ul', 'ol', 'li', 'blockquote', 'hr', 'img', 'sub', 'sup', 'small', 'code']);
const RAW_TAGS = new Set([...RICH_TAGS, 'h5', 'h6', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup', 'col', 'center', 'pre', 'section', 'article', 'header', 'footer']);

const RICH_ATTRS = new Set(['style', 'href', 'src', 'alt', 'title', 'width', 'height', 'align', 'color', 'size', 'data-rc-button', 'data-rc-raw']);
const RAW_ATTRS = new Set([...RICH_ATTRS, 'valign', 'bgcolor', 'border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan', 'role', 'face', 'dir']);

const RICH_CSS = new Set(['color', 'background-color', 'text-align', 'font-size', 'font-weight', 'font-style', 'text-decoration', 'text-decoration-line']);
const RAW_CSS = new Set([...RICH_CSS, 'background', 'font-family', 'line-height', 'letter-spacing', 'text-transform', 'vertical-align', 'width', 'max-width', 'min-width', 'height', 'max-height',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left', 'border-color', 'border-style', 'border-width', 'border-radius', 'border-collapse',
  'display', 'white-space', 'word-break', 'mso-line-height-rule']);

function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', middot: '·', bull: '•', euro: '€', pound: '£' };
function decodeEntities(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    }
    return Object.prototype.hasOwnProperty.call(NAMED, e.toLowerCase()) ? NAMED[e.toLowerCase()] : m;
  });
}

/* ---------- tokenizer ---------- */

/** Splits HTML into text, start-tag and end-tag tokens. Comments, doctypes and <? ?> are dropped. */
function tokenize(html) {
  const tokens = [];
  const s = String(html || '');
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt === -1) { tokens.push({ type: 'text', text: s.slice(i) }); break; }
    if (lt > i) tokens.push({ type: 'text', text: s.slice(i, lt) });
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      i = end === -1 ? s.length : end + 3;
      continue;
    }
    if (s[lt + 1] === '!' || s[lt + 1] === '?') {
      const end = s.indexOf('>', lt);
      i = end === -1 ? s.length : end + 1;
      continue;
    }
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(s.slice(lt, lt + 40));
    if (!m) { tokens.push({ type: 'text', text: '<' }); i = lt + 1; continue; }
    // Find the end of the tag, skipping over quoted attribute values.
    let j = lt + m[0].length;
    let quote = '';
    for (; j < s.length; j += 1) {
      const ch = s[j];
      if (quote) { if (ch === quote) quote = ''; } else if (ch === '"' || ch === "'") quote = ch; else if (ch === '>') break;
    }
    const inner = s.slice(lt + m[0].length, j);
    i = j + 1;
    const name = m[2].toLowerCase();
    if (m[1]) tokens.push({ type: 'end', name });
    else tokens.push({ type: 'start', name, attrs: parseAttrs(inner), selfClosing: /\/\s*$/.test(inner) });
  }
  return tokens;
}

function parseAttrs(src) {
  const attrs = {};
  const re = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(src))) {
    const name = m[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

/* ---------- attribute and CSS checks ---------- */

const BAD_CSS = /expression|javascript:|vbscript:|url\s*\(|@import|behavior|-moz-binding|[<>\\]/i;
const COLOR_RE = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\)|[a-z]{3,20})$/i;

function cleanCss(style, allowed) {
  const out = [];
  for (const decl of String(style || '').split(';')) {
    const idx = decl.indexOf(':');
    if (idx < 1) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const value = decl.slice(idx + 1).trim().replace(/\s*!important$/i, '');
    if (!allowed.has(prop) || !value || value.length > 200 || BAD_CSS.test(value)) continue;
    if ((prop === 'color' || prop === 'background-color' || prop === 'border-color') && !COLOR_RE.test(value)) continue;
    if (prop === 'background' && !/^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|[a-z]{3,20}|none|transparent)$/i.test(value)) continue;
    if (prop === 'text-align' && !/^(left|right|center|justify)$/i.test(value)) continue;
    if (prop === 'font-size') {
      const px = /^(\d+(?:\.\d+)?)px$/i.exec(value);
      const keyword = /^(x-small|small|medium|large|x-large|xx-large|smaller|larger)$/i.test(value);
      const rel = /^(\d+(?:\.\d+)?)(em|rem|%)$/i.exec(value);
      if (!(keyword || (px && +px[1] >= 9 && +px[1] <= 64) || (rel && (rel[2] === '%' ? +rel[1] >= 50 && +rel[1] <= 400 : +rel[1] >= 0.5 && +rel[1] <= 4)))) continue;
    }
    if (prop === 'display' && !/^(block|inline|inline-block|none|table|table-cell|table-row)$/i.test(value)) continue;
    out.push(`${prop}:${value}`);
  }
  return out.join(';');
}

function safeUrl(url, { image = false } = {}) {
  const u = String(url || '').trim();
  if (/^https:\/\/[^\s"'<>]+$/i.test(u)) return u;
  if (!image && /^mailto:[^\s"'<>]+$/i.test(u)) return u;
  return '';
}

const sizeNum = (value, max) => {
  const m = /^(\d{1,4})(%?)$/.exec(String(value || '').trim());
  if (!m) return '';
  return m[2] ? `${Math.min(100, +m[1])}%` : String(Math.min(max, +m[1]));
};

/* <font size=1..7> as the browser draws it */
const FONT_SIZES = { 1: '10px', 2: '13px', 3: '16px', 4: '18px', 5: '24px', 6: '32px', 7: '48px' };

/* ---------- default email styles per tag ---------- */

const BASE = {
  p: 'margin:0 0 16px;',
  div: 'margin:0 0 16px;',
  h1: 'margin:0 0 16px;font-size:28px;line-height:1.25;font-weight:700;',
  h2: 'margin:0 0 14px;font-size:22px;line-height:1.3;font-weight:700;',
  h3: 'margin:0 0 12px;font-size:18px;line-height:1.35;font-weight:700;',
  h4: 'margin:0 0 10px;font-size:16px;line-height:1.4;font-weight:700;',
  ul: 'margin:0 0 16px;padding-left:22px;',
  ol: 'margin:0 0 16px;padding-left:22px;',
  li: 'margin:0 0 6px;',
  blockquote: `margin:0 0 16px;padding:4px 0 4px 14px;border-left:3px solid ${COLORS.quote};color:#4b5563;`,
  a: `color:${COLORS.link};text-decoration:underline;`,
  mark: 'background-color:#fef08a;color:inherit;',
  img: 'display:block;max-width:100%;height:auto;border:0;margin:0 0 16px;',
  hr: `border:0;border-top:1px solid ${COLORS.line};margin:24px 0;`,
  code: 'font-family:Menlo,Consolas,monospace;font-size:14px;background-color:#f3f4f6;padding:1px 4px;',
};
const BUTTON = `display:inline-block;padding:12px 22px;border-radius:8px;background-color:${COLORS.link};color:#ffffff;font-weight:600;text-decoration:none;`;

/* ---------- sanitiser ---------- */

/**
 * Rebuilds a rich body as safe email HTML.
 * opts.fill(text) fills placeholders in plain text; opts.track(url) tags revencast.com links.
 * @returns {{ html: string, text: string }}
 */
function renderRich(body, { fill = (x) => x, track = (x) => x } = {}) {
  const src = String(body || '').trimStart().slice(RICH_MARKER.length);
  const tokens = tokenize(src);
  const out = [];
  const stack = []; // { name, emit, raw }
  let dropDepth = 0;
  let dropName = '';
  let rawDepth = 0;

  const inRaw = () => rawDepth > 0;

  for (const tok of tokens) {
    if (dropDepth) {
      if (tok.type === 'start' && tok.name === dropName && !tok.selfClosing) dropDepth += 1;
      if (tok.type === 'end' && tok.name === dropName) dropDepth -= 1;
      continue;
    }
    if (tok.type === 'text') {
      out.push(escapeHtml(fill(decodeEntities(tok.text))));
      continue;
    }
    if (tok.type === 'start') {
      const { name } = tok;
      if (DROP_WITH_CONTENT.has(name)) {
        if (!tok.selfClosing && !VOID.has(name)) { dropDepth = 1; dropName = name; }
        continue;
      }
      const isRawStart = name === 'div' && 'data-rc-raw' in tok.attrs && !inRaw();
      const raw = inRaw() || isRawStart;
      const allowedTags = raw ? RAW_TAGS : RICH_TAGS;
      const emitted = allowedTags.has(name) ? buildTag(name, tok.attrs, { raw, isRawStart, track }) : '';
      if (emitted) out.push(emitted);
      if (!VOID.has(name) && !tok.selfClosing) {
        stack.push({ name, emit: emitted ? outName(name) : '', raw: isRawStart });
        if (isRawStart) rawDepth += 1;
      }
      continue;
    }
    // end tag: close back to the matching open element, if there is one
    let k = stack.length - 1;
    while (k >= 0 && stack[k].name !== tok.name) k -= 1;
    if (k < 0) continue;
    while (stack.length > k) {
      const open = stack.pop();
      if (open.emit) out.push(`</${open.emit}>`);
      if (open.raw) rawDepth -= 1;
    }
  }
  while (stack.length) {
    const open = stack.pop();
    if (open.emit) out.push(`</${open.emit}>`);
  }
  const html = out.join('').replace(/(<p style="[^"]*">)\s*(<br>)?\s*<\/p>/g, '$1&nbsp;</p>');
  return { html, text: htmlToText(html) };
}

/** Tag names that are rewritten for email clients. */
function outName(name) {
  if (name === 'b') return 'strong';
  if (name === 'i') return 'em';
  if (name === 'strike' || name === 'del') return 's';
  if (name === 'font' || name === 'mark') return 'span';
  return name;
}

function buildTag(name, attrs, { raw, isRawStart, track }) {
  const allowedAttrs = raw ? RAW_ATTRS : RICH_ATTRS;
  const allowedCss = raw ? RAW_CSS : RICH_CSS;
  const tag = outName(name);
  const parts = [];
  let css = cleanCss(attrs.style, allowedCss);

  if (name === 'font') {
    const extra = [];
    if (attrs.color && COLOR_RE.test(attrs.color)) extra.push(`color:${attrs.color}`);
    if (FONT_SIZES[attrs.size]) extra.push(`font-size:${FONT_SIZES[attrs.size]}`);
    if (raw && attrs.face && /^[\w\s,'-]{1,80}$/.test(attrs.face)) extra.push(`font-family:${attrs.face}`);
    css = [extra.join(';'), css].filter(Boolean).join(';');
  }
  if (attrs.align && /^(left|right|center|justify)$/i.test(attrs.align) && !raw) css = [`text-align:${attrs.align.toLowerCase()}`, css].filter(Boolean).join(';');

  if (name === 'a') {
    const href = safeUrl(attrs.href);
    if (!href) return ''; // a link without a safe target becomes plain text
    const finalHref = /^https:/i.test(href) ? track(href) : href;
    const button = 'data-rc-button' in attrs;
    parts.push(`href="${escapeHtml(finalHref)}"`);
    parts.push('target="_blank"');
    css = `${button ? BUTTON : BASE.a}${css}`;
  } else if (name === 'img') {
    const srcUrl = safeUrl(attrs.src, { image: true });
    if (!srcUrl) return '';
    parts.push(`src="${escapeHtml(srcUrl)}"`);
    parts.push(`alt="${escapeHtml(String(attrs.alt || '').slice(0, 200))}"`);
    const w = sizeNum(attrs.width, 1200);
    if (w) parts.push(`width="${w.replace('%', '')}"`);
    if (raw) { const h = sizeNum(attrs.height, 2000); if (h && !h.includes('%')) parts.push(`height="${h}"`); }
    css = `${BASE.img}${css}`;
  } else if (!raw || isRawStart) {
    css = `${(isRawStart ? 'margin:0 0 16px;' : BASE[name] || BASE[tag] || '')}${css}`;
  } else if (BASE[tag] && ['blockquote', 'hr', 'mark', 'code'].includes(tag)) {
    css = `${BASE[tag]}${css}`;
  }

  if (raw) {
    for (const key of ['align', 'valign', 'bgcolor', 'border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan', 'role', 'dir', 'width', 'height']) {
      if (name === 'img' || !(key in attrs) || !allowedAttrs.has(key)) continue;
      const val = String(attrs[key]).trim();
      if (key === 'bgcolor' ? COLOR_RE.test(val) : /^[\w%#.-]{1,20}$/.test(val)) parts.push(`${key}="${escapeHtml(val)}"`);
    }
  }
  if (attrs.title && allowedAttrs.has('title')) parts.push(`title="${escapeHtml(String(attrs.title).slice(0, 200))}"`);
  if (css) parts.push(`style="${escapeHtml(css)}"`);
  return `<${tag}${parts.length ? ` ${parts.join(' ')}` : ''}>`;
}

/* ---------- plain-text part ---------- */

const BLOCKS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'blockquote', 'table', 'tr', 'section', 'article', 'header', 'footer', 'center', 'pre', 'hr']);

/** Plain-text version of sanitised HTML, for the text/plain part of the email. */
function htmlToText(html) {
  const tokens = tokenize(html);
  let out = '';
  const links = [];
  const lists = [];
  for (const tok of tokens) {
    if (tok.type === 'text') { out += decodeEntities(tok.text).replace(/\s+/g, ' '); continue; }
    const { name } = tok;
    if (tok.type === 'start') {
      if (name === 'br') out += '\n';
      else if (name === 'hr') out += '\n\n----------\n\n';
      else if (name === 'img') { if (tok.attrs.alt) out += `[${tok.attrs.alt}]`; }
      else if (name === 'li') {
        const top = lists[lists.length - 1];
        out += `\n${'  '.repeat(Math.max(0, lists.length - 1))}${top && top.ordered ? `${(top.n += 1)}.` : '-'} `;
      } else if (name === 'ul' || name === 'ol') { lists.push({ ordered: name === 'ol', n: 0 }); out += '\n'; }
      else if (name === 'a') links.push({ href: tok.attrs.href || '', start: out.length });
      else if (name === 'td' || name === 'th') out += ' ';
      else if (BLOCKS.has(name)) out += '\n\n';
      continue;
    }
    if (name === 'a') {
      const link = links.pop();
      if (link && link.href) {
        const label = out.slice(link.start).trim();
        const href = link.href.replace(/^mailto:/i, '');
        if (label !== href) out += ` (${href})`;
      }
    } else if (name === 'ul' || name === 'ol') { lists.pop(); out += '\n\n'; }
    else if (BLOCKS.has(name)) out += '\n\n';
  }
  return out
    .split('\n').map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trimEnd().replace(/^ (?=\S)/, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

module.exports = { RICH_MARKER, isRichBody, renderRich, htmlToText, tokenize, decodeEntities };
