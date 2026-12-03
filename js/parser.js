/**
 * js/parser.js — Typora-grade Markdown parsing engine.
 * Works identically in browser globals (globalThis.MdParser) and Node.js (module.exports).
 */
(function (rootScope) {
  'use strict';

  const markedLib =
    typeof globalThis !== 'undefined' && globalThis.marked
      ? globalThis.marked
      : require('../vendor/marked.min.js');

  const ALERT_LABELS = {
    NOTE: 'Note',
    TIP: 'Tip',
    IMPORTANT: 'Important',
    WARNING: 'Warning',
    CAUTION: 'Caution',
  };

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  function cleanUrl(href) {
    if (!href || typeof href !== 'string') return '#';
    const trimmed = href.trim();
    const compact = trimmed.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
    if (/^(javascript:|vbscript:|data:text\/html)/i.test(compact)) {
      return '#';
    }
    return trimmed;
  }

  function resolveRelativeAssetUrl(docPath, relHref) {
    const cleanHref = cleanUrl(relHref);
    if (
      cleanHref === '#' ||
      /^(https?:|data:|blob:|mailto:|#|\/api\/)/i.test(cleanHref)
    ) {
      return cleanHref;
    }
    const cleanRel = cleanHref.replace(/\\/g, '/').split('#')[0].split('?')[0];
    const docDirParts = String(docPath || '')
      .replace(/\\/g, '/')
      .split('/')
      .filter(Boolean);
    if (docDirParts.length > 0) {
      docDirParts.pop(); // drop filename
    }
    const combined = [...docDirParts, ...cleanRel.split('/')];
    const normalized = [];
    for (const seg of combined) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (normalized.length > 0) normalized.pop();
      } else {
        normalized.push(seg);
      }
    }
    return normalized.join('/');
  }

  function slugifyHeading(text, usedIds) {
    const raw = String(text || '')
      .toLowerCase()
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    const base = raw || 'section';
    if (!usedIds) return base;
    let candidate = base;
    let counter = 1;
    while (usedIds.has(candidate)) {
      candidate = `${base}-${counter++}`;
    }
    usedIds.add(candidate);
    return candidate;
  }

  function extractFrontmatter(markdownText) {
    const src = String(markdownText || '');
    const match = src.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!match) {
      return { meta: [], body: src, lineOffset: 0 };
    }
    const yamlBlock = match[1];
    const meta = [];
    let currentListKey = null;
    for (const rawLine of yamlBlock.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (/^-\s+/.test(trimmed) && currentListKey) {
        const item = trimmed.replace(/^-\s+/, '').trim();
        const prev = meta[meta.length - 1];
        if (prev && prev.key === currentListKey) {
          prev.value = prev.value ? `${prev.value}, ${item}` : item;
        }
        continue;
      }
      const kv = rawLine.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (kv) {
        const key = kv[1].trim();
        const val = kv[2].trim().replace(/^["']|["']$/g, '');
        currentListKey = val === '' ? key : null;
        meta.push({ key, value: val });
      }
    }
    const consumed = match[0];
    const lineOffset = (consumed.match(/\n/g) || []).length;
    return {
      meta,
      body: src.slice(consumed.length),
      lineOffset,
    };
  }

  function protectCodeAndExtractMath(bodyText) {
    const codePlaceholders = [];
    const mathPlaceholders = [];

    // 1. Protect fenced code blocks (``` or ~~~)
    let protectedText = bodyText.replace(
      /(^|\n)([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2\3[ \t]*(?=\n|$)/g,
      (m) => {
        const idx = codePlaceholders.length;
        codePlaceholders.push(m);
        return `@@MDCODE_${idx}@@`;
      }
    );

    // 2. Protect inline code spans (`...`)
    protectedText = protectedText.replace(/(`+)([^`\n]*?)\1/g, (m) => {
      const idx = codePlaceholders.length;
      codePlaceholders.push(m);
      return `@@MDCODE_${idx}@@`;
    });

    // 3. Extract block display math $$...$$ (preserve exact newline count for source-line sync)
    protectedText = protectedText.replace(/\$\$([\s\S]+?)\$\$/g, (m, expr) => {
      const idx = mathPlaceholders.length;
      mathPlaceholders.push({ expr: expr.trim(), displayMode: true });
      const nlCount = (m.match(/\n/g) || []).length;
      return `@@MDMATH_${idx}@@` + '\n'.repeat(nlCount);
    });

    // 4. Extract inline math $...$
    protectedText = protectedText.replace(
      /(^|[^\\$])\$(?!\s)((?:\\\$|[^$\n])+?)(?<!\s)\$/g,
      (m, prefix, expr) => {
        const idx = mathPlaceholders.length;
        mathPlaceholders.push({ expr: expr.trim(), displayMode: false });
        return `${prefix}@@MDMATH_${idx}@@`;
      }
    );

    // 5. Restore code placeholders before passing to marked
    const restored = protectedText.replace(/@@MDCODE_(\d+)@@/g, (_, idx) => {
      return codePlaceholders[Number(idx)];
    });

    return { text: restored, mathPlaceholders };
  }

  function renderMathPlaceholders(html, mathPlaceholders) {
    if (!mathPlaceholders || mathPlaceholders.length === 0) return html;
    const katexObj = typeof globalThis !== 'undefined' ? globalThis.katex : null;

    let out = html;
    // Unwrap standalone block math wrapped inside <p>...</p>
    out = out.replace(/<p(?:\s+data-source-line="(\d+)")?>\s*@@MDMATH_(\d+)@@\s*<\/p>/g, (full, line, idxStr) => {
      const entry = mathPlaceholders[Number(idxStr)];
      if (!entry || !entry.displayMode) return full;
      const rendered = renderSingleMath(entry.expr, true, katexObj);
      const lineAttr = line ? ` data-source-line="${line}"` : '';
      return `<div class="math-block"${lineAttr}>${rendered}</div>`;
    });

    // Replace remaining inline/mixed math placeholders
    out = out.replace(/@@MDMATH_(\d+)@@/g, (_, idxStr) => {
      const entry = mathPlaceholders[Number(idxStr)];
      if (!entry) return '';
      const rendered = renderSingleMath(entry.expr, entry.displayMode, katexObj);
      return entry.displayMode
        ? `<div class="math-block">${rendered}</div>`
        : `<span class="math-inline">${rendered}</span>`;
    });

    return out;
  }

  function renderSingleMath(expr, displayMode, katexObj) {
    if (katexObj && typeof katexObj.renderToString === 'function') {
      try {
        return katexObj.renderToString(expr, {
          displayMode,
          throwOnError: false,
          strict: false,
        });
      } catch (_) {
        // fallback below
      }
    }
    return `<code class="math-fallback">${escapeHtml(expr)}</code>`;
  }

  function sanitizeHtml(html) {
    if (!html) return '';
    const purifier = typeof globalThis !== 'undefined' ? globalThis.DOMPurify : null;
    if (purifier && typeof purifier.sanitize === 'function') {
      return purifier.sanitize(String(html), {
        ADD_TAGS: ['input'],
        ADD_ATTR: [
          'target',
          'rel',
          'type',
          'checked',
          'data-source-line',
          'data-task-index',
          'data-mermaid-idx',
          'data-mermaid-code',
          'data-orig-src',
          'loading',
        ],
        FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
      });
    }

    // Fallback sanitizer (used in Node.js test environments without DOMPurify)
    let clean = String(html);
    for (const tag of ['script', 'style', 'iframe', 'object', 'embed']) {
      clean = clean.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), '');
      clean = clean.replace(new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi'), '');
    }
    clean = clean.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    clean = clean.replace(
      /\b(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
      (_, attr, q1, q2, q3) => {
        const val = q1 !== undefined ? q1 : q2 !== undefined ? q2 : q3;
        return `${attr}="${escapeHtml(cleanUrl(val))}"`;
      }
    );
    clean = clean.replace(/(?:javascript|vbscript)\s*:|data:text\/html/gi, '');
    return clean;
  }

  function injectSourceLineAttr(html, line) {
    if (!line) return html;
    return html.replace(/^<([a-zA-Z0-9]+)/, `<$1 data-source-line="${line}"`);
  }

  function highlightCode(text, lang) {
    const hljsObj = typeof globalThis !== 'undefined' ? globalThis.hljs : null;
    if (hljsObj) {
      try {
        if (lang && hljsObj.getLanguage && hljsObj.getLanguage(lang)) {
          return hljsObj.highlight(text, { language: lang, ignoreIllegals: true }).value;
        }
        if (hljsObj.highlightAuto) {
          return hljsObj.highlightAuto(text).value;
        }
      } catch (_) {
        // fallback below
      }
    }
    return escapeHtml(text);
  }

  function extractHeadings(markdownText) {
    const { body } = extractFrontmatter(markdownText);
    const { text: mathSafeBody } = protectCodeAndExtractMath(body);
    const tokens = markedLib.lexer(mathSafeBody, { gfm: true, breaks: false });
    const usedIds = new Set();
    const headings = [];

    for (const token of tokens) {
      if (token.type === 'heading') {
        const cleanText = String(token.text || '')
          .replace(/@@MDMATH_\d+@@/g, '')
          .replace(/[*_`~]/g, '')
          .trim() || String(token.text || '').trim();
        const id = slugifyHeading(cleanText, usedIds);
        headings.push({
          level: token.depth,
          text: cleanText,
          id,
        });
      }
    }
    return headings;
  }

  function renderFrontmatterHtml(meta) {
    if (!meta || meta.length === 0) return '';
    const items = meta
      .map(
        (m) =>
          `<div class="fm-item"><span class="fm-key">${escapeHtml(m.key)}</span><span class="fm-val">${escapeHtml(m.value || '—')}</span></div>`
      )
      .join('');
    return `<div class="md-frontmatter" data-source-line="1">${items}</div>\n`;
  }

  function parseMarkdown(markdownText, options = {}) {
    const { meta, body, lineOffset } = extractFrontmatter(markdownText);
    const { text: preparedBody, mathPlaceholders } = protectCodeAndExtractMath(body);

    const usedIds = new Set();
    const mermaidBlocks = [];
    let taskIdx = 0;

    const instance = new markedLib.Marked({ gfm: true, breaks: false });
    const baseProto = markedLib.Renderer.prototype;

    instance.use({
      renderer: {
        heading(token) {
          const cleanText = String(token.text || '')
            .replace(/@@MDMATH_\d+@@/g, '')
            .replace(/[*_`~]/g, '')
            .trim() || String(token.text || '').trim();
          const id = slugifyHeading(cleanText, usedIds);
          const inner = this.parser.parseInline(token.tokens);
          const lineAttr = token._sourceLine ? ` data-source-line="${token._sourceLine}"` : '';
          return `<h${token.depth} id="${escapeHtml(id)}"${lineAttr}>${inner}</h${token.depth}>\n`;
        },
        paragraph(token) {
          const inner = this.parser.parseInline(token.tokens);
          const lineAttr = token._sourceLine ? ` data-source-line="${token._sourceLine}"` : '';
          return `<p${lineAttr}>${inner}</p>\n`;
        },
        code(token) {
          const lang = String(token.lang || '').trim().split(/\s+/)[0];
          const lineAttr = token._sourceLine ? ` data-source-line="${token._sourceLine}"` : '';
          if (lang.toLowerCase() === 'mermaid') {
            const mIdx = mermaidBlocks.length;
            mermaidBlocks.push(token.text);
            return (
              `<div class="mermaid-block"${lineAttr} data-mermaid-idx="${mIdx}">` +
              `<div class="mermaid-loading">Rendering Mermaid diagram…</div></div>\n`
            );
          }
          const highlighted = highlightCode(token.text, lang);
          const langLabel = lang || 'text';
          return (
            `<div class="code-block"${lineAttr}>` +
            `<div class="code-block-header">` +
            `<span class="code-lang">${escapeHtml(langLabel)}</span>` +
            `<button type="button" class="btn-copy-code" title="Copy code">Copy</button>` +
            `</div>` +
            `<pre><code class="hljs language-${escapeHtml(lang || 'plaintext')}">${highlighted}</code></pre>` +
            `</div>\n`
          );
        },
        blockquote(token) {
          const lineAttr = token._sourceLine ? ` data-source-line="${token._sourceLine}"` : '';
          const firstTok = token.tokens && token.tokens[0];
          if (firstTok && firstTok.type === 'paragraph' && typeof firstTok.text === 'string') {
            const alertMatch = firstTok.text.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:\r?\n)?/i);
            if (alertMatch) {
              const typeUpper = alertMatch[1].toUpperCase();
              const typeLower = typeUpper.toLowerCase();
              // Strip marker from cloned first paragraph tokens
              const strippedText = firstTok.text.slice(alertMatch[0].length);
              const clonedTokens = token.tokens.slice();
              if (strippedText) {
                clonedTokens[0] = {
                  ...firstTok,
                  text: strippedText,
                  tokens: instance.Lexer.lexInline(strippedText),
                };
              } else {
                clonedTokens.shift();
              }
              const bodyHtml = this.parser.parse(clonedTokens);
              return (
                `<div class="md-alert md-alert-${typeLower}"${lineAttr}>` +
                `<div class="md-alert-title">${ALERT_LABELS[typeUpper] || typeUpper}</div>` +
                `<div class="md-alert-body">${bodyHtml}</div>` +
                `</div>\n`
              );
            }
          }
          const inner = this.parser.parse(token.tokens);
          return `<blockquote${lineAttr}>${inner}</blockquote>\n`;
        },
        checkbox(token) {
          const idx = taskIdx++;
          return `<input type="checkbox" class="md-task-checkbox" data-task-index="${idx}"${token.checked ? ' checked' : ''}> `;
        },
        list(token) {
          const html = baseProto.list.call(this, token);
          return injectSourceLineAttr(html, token._sourceLine);
        },
        table(token) {
          const html = baseProto.table.call(this, token);
          return injectSourceLineAttr(html, token._sourceLine);
        },
        hr(token) {
          const lineAttr = token._sourceLine ? ` data-source-line="${token._sourceLine}"` : '';
          return `<hr${lineAttr}>\n`;
        },
        link(token) {
          const safeHref = cleanUrl(token.href);
          const textHtml = this.parser.parseInline(token.tokens);
          const isExt = /^https?:\/\//i.test(safeHref);
          const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : '';
          const extAttrs = isExt ? ' target="_blank" rel="noopener noreferrer"' : '';
          return `<a href="${escapeHtml(safeHref)}"${titleAttr}${extAttrs}>${textHtml}</a>`;
        },
        image(token) {
          const origHref = cleanUrl(token.href);
          let resolvedHref = origHref;
          if (
            options &&
            options.serverMode &&
            options.docPath &&
            origHref !== '#' &&
            !/^(https?:|data:|blob:|\/api\/)/i.test(origHref)
          ) {
            const wsRel = resolveRelativeAssetUrl(options.docPath, origHref);
            const rawPrefix = (options && options.rawUrlPrefix) || '/api/raw?path=';
            resolvedHref = `${rawPrefix}${encodeURIComponent(wsRel)}`;
          }
          const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : '';
          return `<img class="md-image" src="${escapeHtml(resolvedHref)}" data-orig-src="${escapeHtml(origHref)}" alt="${escapeHtml(token.text || '')}"${titleAttr} loading="lazy">`;
        },
      },
    });

    const tokens = instance.lexer(preparedBody);
    let currentLine = 1 + lineOffset;
    for (const token of tokens) {
      token._sourceLine = currentLine;
      if (token.raw) {
        currentLine += (token.raw.match(/\n/g) || []).length;
      }
    }

    const rawBodyHtml = instance.parser(tokens);
    const combinedHtml = renderFrontmatterHtml(meta) + rawBodyHtml;
    let sanitized = sanitizeHtml(combinedHtml);
    if (mermaidBlocks.length > 0) {
      sanitized = sanitized.replace(/data-mermaid-idx="(\d+)"/g, (_, idxStr) => {
        const codeText = mermaidBlocks[Number(idxStr)] || '';
        return `data-mermaid-code="${escapeHtml(codeText)}"`;
      });
    }
    return renderMathPlaceholders(sanitized, mathPlaceholders);
  }

  const api = {
    parseMarkdown,
    extractHeadings,
    extractFrontmatter,
    sanitizeHtml,
    slugifyHeading,
    resolveRelativeAssetUrl,
  };

  if (typeof globalThis !== 'undefined') {
    globalThis.MdParser = api;
  }
  if (typeof rootScope !== 'undefined' && rootScope !== globalThis) {
    rootScope.MdParser = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
