const markedLib = (typeof globalThis !== 'undefined' && globalThis.marked)
  ? globalThis.marked
  : require('./vendor/marked.min.js');

function escapeAttr(str) {
  if (typeof str !== 'string') return '';
  const escapeMap = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return str.replace(/[&<>"']/g, tag => escapeMap[tag]);
}

function cleanUrl(href) {
  if (!href || typeof href !== 'string') return '#';
  const lower = href.toLowerCase().trim();
  // Neutralize dangerous protocols immediately to prevent injection
  if (/^javascript:|vbscript:|data:text\/html/i.test(lower)) {
    return '#';
  }
  return lower;
}

function slugifyHeading(text, usedIds) {
  let slug = text.toLowerCase();
  // Keep Chinese, English, Numbers, Hyphens. Remove spaces -> -
  slug = slug.replace(/[^a-z0-9\u4e00-\u9fa5\-]/g, '');
  // Convert remaining spaces to hyphens (in case of weird characters)
  slug = slug.replace(/\s+/g, '-');
  
  let counter = 0;
  while (usedIds.has(slug)) {
    slug += `-${++counter}`;
  }
  return slug;
}

function sanitizeHtml(html) {
  if (!html) return '';
  
  // Remove dangerous tags and attributes using regex patterns.
  const cleanHtml = html.replace(/\s+on[a-z]+=["'][^"']*["']/gi, '');
  
  let noDangerTags = cleanHtml.replace(/<script[\s\S]*?<\/script>/gi, '');
  noDangerTags = noDangerTags.replace(/<style[\s\S]*?<\/style>/gi, '');
  noDangerTags = noDangerTags.replace(/<iframe[\s\S]*?<\/iframe>/gi, '');
  noDangerTags = noDangerTags.replace(/<object[\s\S]*?<\/object>/gi, '');
  noDangerTags = noDangerTags.replace(/<embed[^>]*>/gi, '');
  
  // Robustly sanitize href and src attributes to catch protocol-based XSS
  // Ensure we handle double/single quotes and values properly
  let sanitized = noDangerTags.replace(/href\s*=\s*["']?([^\s"'>]+)["']?/gi, (match, href) => {
    if (!href) return match;
    const safeHref = cleanUrl(href);
    return `href="${escapeAttr(safeHref)}"`;
  });
  
  sanitized = sanitized.replace(/src\s*=\s*["']?([^\s"'>]+)["']?/gi, (match, src) => {
    if (!src) return match;
    const safeSrc = cleanUrl(src);
    return `src="${escapeAttr(safeSrc)}"`;
  });

  // Additional safety pass: Remove any attribute containing dangerous protocols 
  // that might have slipped through or appear in data-* attributes
  sanitized = sanitized.replace(/javascript\s*:/gi, '');
  sanitized = sanitized.replace(/vbscript\s*:/gi, '');
  sanitized = sanitized.replace(/data:text\/html/gi, '');

  // Remove remaining script/style tags
  sanitized = sanitized.replace(/<script\b[^>]*>/gi, '');
  sanitized = sanitized.replace(/<\/script>/gi, '');
  sanitized = sanitized.replace(/<style\b[^>]*>/gi, '');
  sanitized = sanitized.replace(/<\/style>/gi, '');
  
  // Final cleanup to ensure no dangerous protocols remain as raw text content 
  // in a way that could be executed (e.g. inside img src or alt)
  sanitized = sanitized.replace(/javascript\s*:/gi, '');
  sanitized = sanitized.replace(/vbscript\s*:/gi, '');
  
  return sanitized;
}

function extractHeadings(markdownText) {
  const tokens = markedLib.lexer(String(markdownText || ''));
  const headings = [];
  const usedIds = new Set();
  
  for (const token of tokens) {
    if (token.type === 'heading') {
      const id = slugifyHeading(token.text, usedIds);
      usedIds.add(id);
      headings.push({
        level: token.depth,
        text: token.text,
        id: id
      });
    }
  }
  return headings;
}

function parseMarkdown(markdownText) {
  const usedIds = new Set();
  const instance = new markedLib.Marked({ gfm: true, breaks: false });
  
  instance.use({
    renderer: {
      heading({ tokens, depth, text }) {
        const id = slugifyHeading(text, usedIds);
        usedIds.add(id);
        const innerHtml = this.parser.parseInline(tokens);
        return `<h${depth} id="${escapeAttr(id)}">${innerHtml}</h${depth}>`;
      },
      link({ href, title, tokens }) {
        const safeHref = cleanUrl(href);
        const textHtml = this.parser.parseInline(tokens);
        const isExt = /^https?:\/\//i.test(safeHref);
        const titleAttr = title ? ` title="${escapeAttr(title)}"` : '';
        const extAttrs = isExt ? ' target="_blank" rel="noopener noreferrer"' : '';
        return `<a href="${escapeAttr(safeHref)}"${titleAttr}${extAttrs}>${textHtml}</a>`;
      }
    }
  });

  const rawHtml = instance.parse(String(markdownText || ''));
  return sanitizeHtml(rawHtml);
}

const api = { parseMarkdown, extractHeadings, sanitizeHtml };

if (typeof globalThis !== 'undefined') {
  globalThis.MdParser = api;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = api;
}
