/**
 * js/cm6-live-plugin.js — CodeMirror 6 Hybrid Live Preview (Route A) for Markdown Work & Nano.
 * Reveals raw Markdown syntax strictly on lines/spans touched by the active selection/cursor,
 * while rendering headings, emphasis, links, task checkboxes, HR, code blocks, KaTeX math,
 * Mermaid diagrams, images, and GFM tables cleanly inline/in-place.
 */
(function (global) {
  'use strict';

  const PAIR_MAP = {
    '(': ')',
    '[': ']',
    '{': '}',
    '`': '`',
    '"': '"',
    "'": "'",
  };

  const mermaidSvgCache = new Map();
  let mermaidRenderId = 0;

  function hashText(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function selectionTouchesRange(state, from, to) {
    const doc = state.doc;
    const lineFrom = doc.lineAt(from).from;
    const lineTo = doc.lineAt(to).to;
    for (const r of state.selection.ranges) {
      if (r.from <= lineTo && r.to >= lineFrom) {
        return true;
      }
    }
    return false;
  }

  function selectionTouchesExact(state, from, to) {
    for (const r of state.selection.ranges) {
      if (r.from <= to && r.to >= from) {
        return true;
      }
    }
    return false;
  }

  function detectFrontmatterEnd(doc) {
    if (doc.lines < 3 || doc.line(1).text.trim() !== '---') return 0;
    const maxScan = Math.min(doc.lines, 40);
    for (let ln = 2; ln <= maxScan; ln++) {
      const t = doc.line(ln).text.trim();
      if (t === '---' || t === '...') {
        return ln;
      }
    }
    return 0;
  }

  function isPreviewDarkEnv() {
    if (global.MdThemes && typeof global.MdThemes.isPreviewDark === 'function') {
      return global.MdThemes.isPreviewDark();
    }
    const g = document.body.getAttribute('data-global-theme') || 'claude-light';
    return ['claude-dark', 'dark', 'forest', 'ocean'].includes(g);
  }

  function resolveLiveImageSrc(origUrl, getAssetContext) {
    const raw = String(origUrl || '').trim();
    if (!raw || /^(https?:|data:|blob:|#)/i.test(raw)) return raw;
    if (raw.startsWith('/api/raw?') || raw.startsWith('http://mdraw.localhost/')) return raw;

    const ctx = typeof getAssetContext === 'function' ? getAssetContext() : null;
    if (!ctx || !ctx.serverMode) return raw;

    const prefix = ctx.rawUrlPrefix || '/api/raw?path=';
    const docDirParts = String(ctx.docPath || '')
      .replace(/\\/g, '/')
      .split('/')
      .filter(Boolean);
    if (docDirParts.length > 0) docDirParts.pop();

    const cleanRel = raw.replace(/\\/g, '/').split('#')[0].split('?')[0];
    const norm = [];
    for (const seg of [...docDirParts, ...cleanRel.split('/')]) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (norm.length > 0) norm.pop();
      } else {
        norm.push(seg);
      }
    }
    return `${prefix}${encodeURIComponent(norm.join('/'))}`;
  }

  function createLivePluginBundle(options = {}) {
    const cm = global.MdCm6;
    if (!cm) throw new Error('MdCm6 vendor bundle is not loaded');

    const {
      EditorState,
      StateEffect,
      StateField,
      Compartment,
      Prec,
      EditorView,
      Decoration,
      ViewPlugin,
      WidgetType,
      keymap,
      drawSelection,
      highlightActiveLine,
      placeholder,
      defaultKeymap,
      history,
      historyKeymap,
      indentWithTab,
      syntaxTree,
      HighlightStyle,
      syntaxHighlighting,
      bracketMatching,
      markdown,
      markdownLanguage,
      tags,
      GFM,
    } = cm;

    // --- WidgetTypes ---
    class HrWidget extends WidgetType {
      eq() {
        return true;
      }
      toDOM() {
        const hr = document.createElement('div');
        hr.className = 'cm-live-hr';
        return hr;
      }
      ignoreEvent() {
        return false;
      }
    }

    class TaskWidget extends WidgetType {
      constructor(checked, from, to) {
        super();
        this.checked = checked;
        this.from = from;
        this.to = to;
      }
      eq(other) {
        return other.checked === this.checked && other.from === this.from && other.to === this.to;
      }
      toDOM(view) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'cm-live-task-cb';
        cb.checked = this.checked;
        cb.title = 'Click to toggle task status';
        cb.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const curSlice = view.state.doc.sliceString(this.from, this.to);
          const next = /\[x\]/i.test(curSlice) ? '[ ]' : '[x]';
          view.dispatch({
            changes: { from: this.from, to: this.to, insert: next },
          });
        });
        return cb;
      }
      ignoreEvent() {
        return true;
      }
    }

    class MathWidget extends WidgetType {
      constructor(expr, displayMode, from) {
        super();
        this.expr = expr;
        this.displayMode = Boolean(displayMode);
        this.from = from;
      }
      eq(other) {
        return other.expr === this.expr && other.displayMode === this.displayMode;
      }
      toDOM(view) {
        const wrap = document.createElement(this.displayMode ? 'div' : 'span');
        wrap.className = this.displayMode ? 'cm-live-math-block' : 'cm-live-math-inline';
        wrap.title = 'Click to edit formula source';
        if (global.katex && typeof global.katex.renderToString === 'function') {
          try {
            wrap.innerHTML = global.katex.renderToString(this.expr, {
              displayMode: this.displayMode,
              throwOnError: false,
            });
          } catch (_) {
            wrap.textContent = this.displayMode ? `$$${this.expr}$$` : `$${this.expr}$`;
          }
        } else {
          wrap.textContent = this.displayMode ? `$$${this.expr}$$` : `$${this.expr}$`;
        }
        wrap.addEventListener('mousedown', (e) => {
          e.preventDefault();
          const target = Math.min(view.state.doc.length, this.from + (this.displayMode ? 2 : 1));
          view.dispatch({
            selection: { anchor: target },
            scrollIntoView: true,
          });
          view.focus();
        });
        return wrap;
      }
      ignoreEvent() {
        return true;
      }
    }

    class MermaidWidget extends WidgetType {
      constructor(code, from) {
        super();
        this.code = code;
        this.from = from;
      }
      eq(other) {
        return other.code === this.code;
      }
      toDOM(view) {
        const box = document.createElement('div');
        box.className = 'cm-live-mermaid';
        box.title = 'Click to edit Mermaid source';

        const key = `${isPreviewDarkEnv() ? 'd' : 'l'}:${hashText(this.code)}`;
        const cached = mermaidSvgCache.get(key);
        if (cached) {
          box.innerHTML = cached;
        } else if (global.mermaid && typeof global.mermaid.render === 'function') {
          box.innerHTML = '<div class="cm-live-mermaid-loading">Rendering Mermaid diagram…</div>';
          try {
            global.mermaid.initialize({
              startOnLoad: false,
              theme: isPreviewDarkEnv() ? 'dark' : 'default',
              securityLevel: 'strict',
            });
          } catch (_) {}
          const id = `cm-mmd-${++mermaidRenderId}`;
          global.mermaid
            .render(id, this.code)
            .then((res) => {
              if (res && res.svg) {
                mermaidSvgCache.set(key, res.svg);
                if (box.isConnected) box.innerHTML = res.svg;
              }
            })
            .catch((err) => {
              if (box.isConnected) {
                box.innerHTML = `<pre class="mermaid-error">Mermaid syntax error: ${String(err?.message || err)}</pre>`;
              }
            });
        } else {
          box.textContent = this.code;
        }

        box.addEventListener('mousedown', (e) => {
          e.preventDefault();
          const lineEnd = view.state.doc.lineAt(this.from).to;
          const target = Math.min(view.state.doc.length, lineEnd + 1);
          view.dispatch({
            selection: { anchor: target },
            scrollIntoView: true,
          });
          view.focus();
        });
        return box;
      }
      ignoreEvent() {
        return true;
      }
    }

    class TableWidget extends WidgetType {
      constructor(raw, from) {
        super();
        this.raw = raw;
        this.from = from;
      }
      eq(other) {
        return other.raw === this.raw;
      }
      toDOM(view) {
        const box = document.createElement('div');
        box.className = 'cm-live-table markdown-body';
        box.title = 'Click table to edit Markdown source';
        if (global.MdParser && typeof global.MdParser.parseMarkdown === 'function') {
          try {
            box.innerHTML = global.MdParser.parseMarkdown(this.raw, {});
          } catch (_) {
            box.textContent = this.raw;
          }
        } else {
          box.textContent = this.raw;
        }
        box.addEventListener('mousedown', (e) => {
          e.preventDefault();
          view.dispatch({
            selection: { anchor: this.from },
            scrollIntoView: true,
          });
          view.focus();
        });
        return box;
      }
      ignoreEvent() {
        return true;
      }
    }

    class ImageWidget extends WidgetType {
      constructor(alt, src, from) {
        super();
        this.alt = alt;
        this.src = src;
        this.from = from;
      }
      eq(other) {
        return other.alt === this.alt && other.src === this.src;
      }
      toDOM(view) {
        const span = document.createElement('span');
        span.className = 'cm-live-image-wrap';
        span.title = 'Click to edit image Markdown';

        const img = document.createElement('img');
        img.className = 'cm-live-image';
        img.alt = this.alt || 'image';
        img.loading = 'lazy';
        img.src = resolveLiveImageSrc(this.src, options.getAssetContext);
        img.addEventListener('error', () => {
          span.textContent = `🖼 ${this.alt || this.src}`;
          span.classList.add('is-fallback');
        });
        span.appendChild(img);

        span.addEventListener('mousedown', (e) => {
          e.preventDefault();
          view.dispatch({
            selection: { anchor: this.from },
            scrollIntoView: true,
          });
          view.focus();
        });
        return span;
      }
      ignoreEvent() {
        return true;
      }
    }

    class LinkBadgeWidget extends WidgetType {
      constructor(label, url, from) {
        super();
        this.label = label;
        this.url = url;
        this.from = from;
      }
      eq(other) {
        return other.label === this.label && other.url === this.url && other.from === this.from;
      }
      toDOM(view) {
        const a = document.createElement('a');
        a.className = 'cm-live-link';
        a.href = this.url || '#';
        a.textContent = this.label || this.url;
        a.title = `${this.url} (Click to edit source; Ctrl+Click to open link)`;
        a.addEventListener('mousedown', (e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            if (/^https?:\/\//i.test(this.url) && global.MdApi?.openExternal) {
              global.MdApi.openExternal(this.url);
            }
            return;
          }
          e.preventDefault();
          view.dispatch({
            selection: { anchor: this.from + 1 },
            scrollIntoView: true,
          });
          view.focus();
        });
        a.addEventListener('click', (e) => e.preventDefault());
        return a;
      }
      ignoreEvent() {
        return true;
      }
    }

    // --- Block-level Live Decorations (StateField: allowed to replace across newlines!) ---
    function computeBlockDecorations(state) {
      const decos = [];
      const doc = state.doc;
      const tree = syntaxTree(state);
      const occupied = [];

      tree.iterate({
        enter(node) {
          if (node.name === 'FencedCode') {
            let infoText = '';
            let codeStart = -1;
            let codeEnd = -1;
            const cursor = node.node.cursor();
            if (cursor.firstChild()) {
              do {
                if (cursor.name === 'CodeInfo') {
                  infoText = doc.sliceString(cursor.from, cursor.to).trim().split(/\s+/)[0].toLowerCase();
                } else if (cursor.name === 'CodeText') {
                  codeStart = cursor.from;
                  codeEnd = cursor.to;
                }
              } while (cursor.nextSibling());
            }
            if (infoText === 'mermaid') {
              occupied.push([node.from, node.to]);
              if (!selectionTouchesRange(state, node.from, node.to)) {
                const rawCode = codeStart >= 0 && codeEnd >= codeStart ? doc.sliceString(codeStart, codeEnd) : '';
                decos.push(
                  Decoration.replace({
                    widget: new MermaidWidget(rawCode, node.from),
                    block: true,
                  }).range(node.from, node.to)
                );
              }
            } else {
              occupied.push([node.from, node.to]);
            }
            return false;
          }

          if (node.name === 'Table') {
            occupied.push([node.from, node.to]);
            if (!selectionTouchesRange(state, node.from, node.to)) {
              const rawTable = doc.sliceString(node.from, node.to);
              decos.push(
                Decoration.replace({
                  widget: new TableWidget(rawTable, node.from),
                  block: true,
                }).range(node.from, node.to)
              );
            }
            return false;
          }
        },
      });

      // Multi-line $$...$$ display math blocks outside FencedCode / Table / Frontmatter
      const fmEndLine = detectFrontmatterEnd(doc);
      const scanStartLine = fmEndLine > 0 ? fmEndLine + 1 : 1;
      let openMathLine = null;
      for (let ln = scanStartLine; ln <= doc.lines; ln++) {
        const line = doc.line(ln);
        const insideOccupied = occupied.some(([f, t]) => line.from >= f && line.to <= t);
        if (insideOccupied) {
          openMathLine = null;
          continue;
        }
        const trimmed = line.text.trim();
        if (trimmed === '$$') {
          if (openMathLine === null) {
            openMathLine = ln;
          } else {
            const fromPos = doc.line(openMathLine).from;
            const toPos = line.to;
            if (ln > openMathLine + 1 && !selectionTouchesRange(state, fromPos, toPos)) {
              const expr = doc.sliceString(doc.line(openMathLine + 1).from, line.from).trim();
              decos.push(
                Decoration.replace({
                  widget: new MathWidget(expr, true, fromPos),
                  block: true,
                }).range(fromPos, toPos)
              );
            }
            openMathLine = null;
          }
        } else if (
          openMathLine === null &&
          trimmed.startsWith('$$') &&
          trimmed.endsWith('$$') &&
          trimmed.length > 4
        ) {
          // Single-line $$expr$$ display block
          const fromPos = line.from;
          const toPos = line.to;
          if (!selectionTouchesRange(state, fromPos, toPos)) {
            const expr = trimmed.slice(2, -2).trim();
            decos.push(
              Decoration.replace({
                widget: new MathWidget(expr, true, fromPos),
                block: true,
              }).range(fromPos, toPos)
            );
          }
        }
      }

      return Decoration.set(decos, true);
    }

    const setLiveEnabledEffect = StateEffect.define();

    const liveBlockField = StateField.define({
      create(state) {
        return computeBlockDecorations(state);
      },
      update(value, tr) {
        for (const eff of tr.effects) {
          if (eff.is(setLiveEnabledEffect)) {
            return eff.value ? computeBlockDecorations(tr.state) : Decoration.none;
          }
        }
        if (tr.docChanged || tr.selection) {
          return computeBlockDecorations(tr.state);
        }
        return value;
      },
      provide(f) {
        return EditorView.decorations.from(f);
      },
    });

    // --- Inline & Single-Line Live Decorations (ViewPlugin over visibleRanges) ---
    function computeInlineDecorations(view) {
      const state = view.state;
      const doc = state.doc;
      const tree = syntaxTree(state);
      const decos = [];
      const fmEndLine = detectFrontmatterEnd(doc);
      const codeRanges = [];

      // Collect frontmatter styling
      if (fmEndLine > 0) {
        const fmFrom = doc.line(1).from;
        const fmTo = doc.line(fmEndLine).to;
        const active = selectionTouchesRange(state, fmFrom, fmTo);
        for (let ln = 1; ln <= fmEndLine; ln++) {
          const line = doc.line(ln);
          decos.push(
            Decoration.line({
              class: active ? 'cm-live-fm-line is-active' : 'cm-live-fm-line',
            }).range(line.from)
          );
        }
      }

      for (const { from: visFrom, to: visTo } of view.visibleRanges) {
        tree.iterate({
          from: visFrom,
          to: visTo,
          enter(node) {
            // Skip frontmatter region lines from horizontal rule / setext styling
            if (fmEndLine > 0) {
              const fmTo = doc.line(fmEndLine).to;
              if (node.from <= fmTo) return;
            }

            if (node.name === 'FencedCode') {
              codeRanges.push([node.from, node.to]);
              const startLine = doc.lineAt(node.from).number;
              const endLine = doc.lineAt(node.to).number;
              const active = selectionTouchesRange(state, node.from, node.to);
              for (let ln = startLine; ln <= endLine; ln++) {
                const l = doc.line(ln);
                const cls =
                  ln === startLine
                    ? 'cm-live-code-line cm-live-code-first'
                    : ln === endLine
                      ? 'cm-live-code-line cm-live-code-last'
                      : 'cm-live-code-line';
                decos.push(Decoration.line({ class: cls }).range(l.from));
              }
              if (!active) {
                const openL = doc.line(startLine);
                if (openL.from < openL.to) {
                  decos.push(Decoration.mark({ class: 'cm-live-fence-muted' }).range(openL.from, openL.to));
                }
                const closeL = doc.line(endLine);
                if (closeL.number !== openL.number && closeL.from < closeL.to) {
                  decos.push(Decoration.mark({ class: 'cm-live-fence-muted' }).range(closeL.from, closeL.to));
                }
              }
              return false;
            }

            if (node.name === 'Table') {
              codeRanges.push([node.from, node.to]);
              return false;
            }

            if (node.name === 'Blockquote') {
              const startLine = doc.lineAt(node.from).number;
              const endLine = doc.lineAt(node.to).number;
              const firstLineText = doc.line(startLine).text;
              const alertM = firstLineText.match(/^\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i);
              const extraClass = alertM ? ` cm-live-alert cm-live-alert-${alertM[1].toLowerCase()}` : '';
              for (let ln = startLine; ln <= endLine; ln++) {
                const l = doc.line(ln);
                decos.push(Decoration.line({ class: `cm-live-quote-line${extraClass}` }).range(l.from));
              }
              return;
            }

            if (node.name === 'QuoteMark') {
              if (!selectionTouchesRange(state, node.from, node.to)) {
                const lTo = doc.lineAt(node.from).to;
                const after = doc.sliceString(node.to, Math.min(lTo, node.to + 1)) === ' ' ? node.to + 1 : node.to;
                decos.push(Decoration.replace({}).range(node.from, after));
              }
              return;
            }

            if (node.name.startsWith('ATXHeading')) {
              const level = Number(node.name.slice('ATXHeading'.length)) || 1;
              const line = doc.lineAt(node.from);
              decos.push(Decoration.line({ class: `cm-live-h cm-live-h${level}` }).range(line.from));
              return;
            }

            if (node.name === 'HeaderMark') {
              if (!selectionTouchesRange(state, node.from, node.to)) {
                const lTo = doc.lineAt(node.from).to;
                const after = doc.sliceString(node.to, Math.min(lTo, node.to + 1)) === ' ' ? node.to + 1 : node.to;
                decos.push(Decoration.replace({}).range(node.from, after));
              }
              return;
            }

            if (node.name === 'StrongEmphasis') {
              decos.push(Decoration.mark({ class: 'cm-live-bold' }).range(node.from, node.to));
              return;
            }

            if (node.name === 'Emphasis') {
              decos.push(Decoration.mark({ class: 'cm-live-italic' }).range(node.from, node.to));
              return;
            }

            if (node.name === 'Strikethrough') {
              decos.push(Decoration.mark({ class: 'cm-live-strike' }).range(node.from, node.to));
              return;
            }

            if (node.name === 'EmphasisMark' || node.name === 'StrikethroughMark') {
              const parent = node.node.parent;
              if (parent && !selectionTouchesExact(state, parent.from, parent.to)) {
                decos.push(Decoration.replace({}).range(node.from, node.to));
              }
              return;
            }

            if (node.name === 'InlineCode') {
              codeRanges.push([node.from, node.to]);
              decos.push(Decoration.mark({ class: 'cm-live-inline-code' }).range(node.from, node.to));
              return;
            }

            if (node.name === 'CodeMark') {
              const parent = node.node.parent;
              if (parent && parent.name === 'InlineCode' && !selectionTouchesExact(state, parent.from, parent.to)) {
                decos.push(Decoration.replace({}).range(node.from, node.to));
              }
              return;
            }

            if (node.name === 'TaskMarker') {
              if (!selectionTouchesExact(state, node.from, node.to)) {
                const txt = doc.sliceString(node.from, node.to);
                const checked = /\[x\]/i.test(txt);
                decos.push(
                  Decoration.replace({
                    widget: new TaskWidget(checked, node.from, node.to),
                  }).range(node.from, node.to)
                );
              }
              return;
            }

            if (node.name === 'HorizontalRule') {
              if (!selectionTouchesRange(state, node.from, node.to)) {
                decos.push(Decoration.replace({ widget: new HrWidget() }).range(node.from, node.to));
              }
              return;
            }

            if (node.name === 'Link') {
              if (!selectionTouchesExact(state, node.from, node.to)) {
                const rawLink = doc.sliceString(node.from, node.to);
                const m = rawLink.match(/^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/);
                if (m) {
                  decos.push(
                    Decoration.replace({
                      widget: new LinkBadgeWidget(m[1], m[2], node.from),
                    }).range(node.from, node.to)
                  );
                }
              }
              return false;
            }

            if (node.name === 'Image') {
              if (!selectionTouchesExact(state, node.from, node.to)) {
                const rawImg = doc.sliceString(node.from, node.to);
                const m = rawImg.match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/);
                if (m) {
                  decos.push(
                    Decoration.replace({
                      widget: new ImageWidget(m[1], m[2], node.from),
                    }).range(node.from, node.to)
                  );
                }
              }
              return false;
            }
          },
        });

        // Inline $...$ math inside visible single lines (skipping code & math blocks)
        let pos = visFrom;
        while (pos <= visTo) {
          const line = doc.lineAt(pos);
          if (line.number > fmEndLine) {
            const text = line.text;
            const inlineMathRe = /(^|[^\\$])\$(?!\$)([^$\n]+?)\$/g;
            let m;
            while ((m = inlineMathRe.exec(text)) !== null) {
              const startOffset = m.index + m[1].length;
              const endOffset = m.index + m[0].length;
              const expr = m[2];
              if (!expr.trim() || /^\s|\s$/.test(expr)) continue;
              const absFrom = line.from + startOffset;
              const absTo = line.from + endOffset;
              const inCode = codeRanges.some(([cf, ct]) => absFrom >= cf && absTo <= ct);
              if (inCode) continue;
              if (!selectionTouchesExact(state, absFrom, absTo)) {
                decos.push(
                  Decoration.replace({
                    widget: new MathWidget(expr.trim(), false, absFrom),
                  }).range(absFrom, absTo)
                );
              }
            }
          }
          if (line.to >= visTo) break;
          pos = line.to + 1;
        }
      }

      return Decoration.set(decos, true);
    }

    const liveInlinePlugin = ViewPlugin.fromClass(
      class {
        constructor(view) {
          this.decorations = computeInlineDecorations(view);
        }
        update(update) {
          if (update.docChanged || update.selectionSet || update.viewportChanged) {
            this.decorations = computeInlineDecorations(update.view);
          }
        }
      },
      {
        decorations: (v) => v.decorations,
      }
    );

    const liveTheme = EditorView.theme({
      '&': {
        height: '100%',
        backgroundColor: 'transparent',
        color: 'var(--panel-fg)',
        fontFamily: 'var(--md-mono-family)',
        fontSize: 'var(--editor-font-size, 14px)',
      },
      '.cm-scroller': {
        overflow: 'auto',
        overscrollBehavior: 'contain',
        fontFamily: 'inherit',
        lineHeight: '1.7',
      },
      '.cm-content': {
        padding: '20px 26px',
        caretColor: 'var(--panel-accent)',
      },
      '&.cm-focused': {
        outline: 'none',
      },
      '.cm-cursor, .cm-dropCursor': {
        borderLeftColor: 'var(--panel-accent)',
        borderLeftWidth: '2px',
      },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
        backgroundColor: 'var(--panel-hover)',
      },
      '.cm-activeLine': {
        backgroundColor: 'color-mix(in srgb, var(--panel-hover) 32%, transparent)',
      },
      '.cm-placeholder': {
        color: 'var(--panel-muted)',
      },
    });

    const themeHighlight = syntaxHighlighting(
      HighlightStyle.define([
        { tag: tags.heading, color: 'var(--panel-accent)', fontWeight: '700' },
        { tag: tags.strong, fontWeight: '700' },
        { tag: tags.emphasis, fontStyle: 'italic' },
        { tag: tags.strikethrough, textDecoration: 'line-through', color: 'var(--panel-muted)' },
        { tag: tags.link, color: 'var(--panel-link)' },
        { tag: tags.url, color: 'var(--panel-muted)' },
        { tag: [tags.meta, tags.processingInstruction], color: 'var(--panel-muted)' },
        { tag: tags.comment, color: 'var(--syn-comment)', fontStyle: 'italic' },
        { tag: tags.keyword, color: 'var(--syn-keyword)' },
        { tag: tags.string, color: 'var(--syn-string)' },
        { tag: tags.number, color: 'var(--syn-number)' },
        { tag: tags.function(tags.variableName), color: 'var(--syn-function)' },
        { tag: tags.atom, color: 'var(--syn-constant)' },
        { tag: tags.monospace, color: 'var(--panel-accent)' },
      ])
    );

    const liveCompartment = new Compartment();
    const tabSizeCompartment = new Compartment();
    const placeholderCompartment = new Compartment();

    return {
      EditorState,
      StateEffect,
      Prec,
      EditorView,
      keymap,
      drawSelection,
      highlightActiveLine,
      placeholder,
      defaultKeymap,
      history,
      historyKeymap,
      indentWithTab,
      markdown,
      markdownLanguage,
      bracketMatching,
      GFM,
      liveCompartment,
      tabSizeCompartment,
      placeholderCompartment,
      setLiveEnabledEffect,
      liveExtensions: [liveBlockField, liveInlinePlugin],
      liveTheme,
      themeHighlight,
    };
  }

  function createLiveView(hostEl, opts = {}) {
    const bundle = createLivePluginBundle(opts);
    const {
      EditorState,
      Prec,
      EditorView,
      keymap,
      drawSelection,
      highlightActiveLine,
      placeholder,
      defaultKeymap,
      history,
      historyKeymap,
      markdown,
      markdownLanguage,
      bracketMatching,
      GFM,
      liveCompartment,
      tabSizeCompartment,
      placeholderCompartment,
      setLiveEnabledEffect,
      liveExtensions,
      liveTheme,
      themeHighlight,
    } = bundle;

    let liveEnabled = opts.livePreview !== false;
    let tabSize = Number(opts.tabSize) === 4 ? 4 : 2;
    let autoPair = opts.autoPair !== false;
    let smartEnter = opts.smartEnter !== false;
    let caretCenterRaf = 0;

    function dispatchChange(docFrom, docTo, insert, selFrom, selTo) {
      view.dispatch({
        changes: { from: docFrom, to: docTo, insert },
        selection: { anchor: selFrom, head: selTo !== undefined ? selTo : selFrom },
        scrollIntoView: true,
      });
      view.focus();
    }

    function handleSmartEnterCm(v) {
      if (!smartEnter) return false;
      const sel = v.state.selection.main;
      if (!sel.empty) return false;
      const line = v.state.doc.lineAt(sel.from);
      const before = line.text.slice(0, sel.from - line.from);

      let m = before.match(/^(\s*)([-*])\s+\[([ xX])\]\s*(.*)$/);
      if (m) {
        if (!m[4].trim()) {
          dispatchChange(line.from, sel.from, '', line.from, line.from);
        } else {
          const cont = `\n${m[1]}${m[2]} [ ] `;
          dispatchChange(sel.from, sel.from, cont, sel.from + cont.length);
        }
        return true;
      }
      m = before.match(/^(\s*)([-*+])\s+(.*)$/);
      if (m) {
        if (!m[3].trim()) {
          dispatchChange(line.from, sel.from, '', line.from, line.from);
        } else {
          const cont = `\n${m[1]}${m[2]} `;
          dispatchChange(sel.from, sel.from, cont, sel.from + cont.length);
        }
        return true;
      }
      m = before.match(/^(\s*)(\d+)\.\s+(.*)$/);
      if (m) {
        if (!m[3].trim()) {
          dispatchChange(line.from, sel.from, '', line.from, line.from);
        } else {
          const cont = `\n${m[1]}${Number(m[2]) + 1}. `;
          dispatchChange(sel.from, sel.from, cont, sel.from + cont.length);
        }
        return true;
      }
      m = before.match(/^(\s*>\s?)(.*)$/);
      if (m) {
        if (!m[2].trim()) {
          dispatchChange(line.from, sel.from, '', line.from, line.from);
        } else {
          const cont = `\n${m[1]}`;
          dispatchChange(sel.from, sel.from, cont, sel.from + cont.length);
        }
        return true;
      }
      return false;
    }

    function handleTabCm(v, shiftKey) {
      const sel = v.state.selection.main;
      const indent = ' '.repeat(tabSize);
      if (sel.empty && !shiftKey) {
        dispatchChange(sel.from, sel.to, indent, sel.from + indent.length);
        return true;
      }
      const startLine = v.state.doc.lineAt(sel.from).number;
      const endLine = v.state.doc.lineAt(sel.to).number;
      const dedentRe = new RegExp(`^(?:\t| {1,${tabSize}})`);
      const changes = [];
      for (let ln = startLine; ln <= endLine; ln++) {
        const l = v.state.doc.line(ln);
        if (shiftKey) {
          const match = l.text.match(dedentRe);
          if (match) changes.push({ from: l.from, to: l.from + match[0].length, insert: '' });
        } else {
          changes.push({ from: l.from, to: l.from, insert: indent });
        }
      }
      if (changes.length > 0) {
        v.dispatch({ changes });
      }
      return true;
    }

    const customKeymap = Prec.highest(
      keymap.of([
        { key: 'Enter', run: (v) => handleSmartEnterCm(v) },
        { key: 'Tab', run: (v) => handleTabCm(v, false), shift: (v) => handleTabCm(v, true) },
      ])
    );

    const autoPairHandler = EditorView.inputHandler.of((v, from, to, text) => {
      if (!autoPair || v.composing) return false;
      const close = PAIR_MAP[text];
      if (!close) return false;
      const sel = v.state.selection.main;
      if (!sel.empty) {
        const selected = v.state.doc.sliceString(sel.from, sel.to);
        v.dispatch({
          changes: { from: sel.from, to: sel.to, insert: `${text}${selected}${close}` },
          selection: { anchor: sel.from + 1, head: sel.from + 1 + selected.length },
        });
        return true;
      }
      if (text === close && v.state.doc.sliceString(from, from + 1) === close) {
        v.dispatch({ selection: { anchor: from + 1 } });
        return true;
      }
      const nextChar = v.state.doc.sliceString(from, from + 1);
      if (!nextChar || /[\s)\]}\n.,;:]/.test(nextChar)) {
        v.dispatch({
          changes: { from, to, insert: `${text}${close}` },
          selection: { anchor: from + 1 },
        });
        return true;
      }
      return false;
    });

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged && typeof opts.onInput === 'function') {
        opts.onInput(update.state.doc.toString());
      }
      if ((update.docChanged || update.selectionSet) && typeof opts.onCursorChange === 'function') {
        const pos = update.state.selection.main.head;
        const line = update.state.doc.lineAt(pos);
        const isPointerDrag =
          !update.state.selection.main.empty &&
          update.transactions.some((tr) => tr.isUserEvent('select.pointer'));
        opts.onCursorChange({
          line: line.number,
          col: pos - line.from + 1,
          pos,
          isPointerDrag,
        });
      }
      if (update.geometryChanged && typeof opts.onGeometryChange === 'function') {
        opts.onGeometryChange();
      }
    });

    const pasteHandler = EditorView.domEventHandlers({
      paste(event) {
        const items = event.clipboardData?.items;
        if (!items || typeof opts.onImagePaste !== 'function') return false;
        for (const item of items) {
          if (item.type && item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (file) {
              event.preventDefault();
              opts.onImagePaste(file);
              return true;
            }
          }
        }
        return false;
      },
    });

    const state = EditorState.create({
      doc: String(opts.initialValue || ''),
      extensions: [
        customKeymap,
        history(),
        drawSelection(),
        highlightActiveLine(),
        bracketMatching(),
        EditorView.lineWrapping,
        markdown({ base: markdownLanguage, extensions: GFM }),
        themeHighlight,
        liveTheme,
        tabSizeCompartment.of(EditorState.tabSize.of(tabSize)),
        placeholderCompartment.of(placeholder(opts.placeholder || '')),
        liveCompartment.of(liveEnabled ? liveExtensions : []),
        autoPairHandler,
        pasteHandler,
        updateListener,
        keymap.of([...defaultKeymap, ...historyKeymap]),
      ],
    });

    const view = new EditorView({ state, parent: hostEl });
    hostEl.classList.toggle('is-live-preview', liveEnabled);

    function getContentTopPadding() {
      const baseTop = view.lineBlockAt(0).top;
      if (baseTop > 0) return 0;
      return parseFloat(getComputedStyle(view.contentDOM).paddingTop) || 0;
    }

    function readCenterMeasurement() {
      const scroller = view.scrollDOM;
      if (!scroller || scroller.clientHeight <= 0) return null;
      const pos = view.state.selection.main.head;
      const coords = view.coordsAtPos(pos);
      const scrollerRect = scroller.getBoundingClientRect();
      const block = view.lineBlockAt(pos);
      return {
        coords,
        scrollerTop: scrollerRect.top,
        scrollTop: scroller.scrollTop,
        clientHeight: scroller.clientHeight,
        scrollHeight: scroller.scrollHeight,
        blockTop: block.top,
        blockHeight: block.height,
        topPad: getContentTopPadding(),
      };
    }

    function applyCenterMeasurement(m, allowCoarseScroll) {
      if (!m) return false;
      const scroller = view.scrollDOM;
      const targetOffset = m.clientHeight * 0.45;
      const maxScroll = Math.max(0, m.scrollHeight - m.clientHeight);
      if (m.coords) {
        const caretMid = (m.coords.top + m.coords.bottom) * 0.5;
        const caretDocY = m.scrollTop + (caretMid - m.scrollerTop);
        const desired = Math.max(0, Math.min(maxScroll, caretDocY - targetOffset));
        if (Math.abs(scroller.scrollTop - desired) > 1.5) {
          scroller.scrollTop = desired;
        }
        return true;
      }
      if (allowCoarseScroll) {
        const approxMid = m.topPad + m.blockTop + Math.min(m.blockHeight, 24) * 0.5;
        const coarse = Math.max(0, Math.min(maxScroll, approxMid - targetOffset));
        if (Math.abs(scroller.scrollTop - coarse) > 1.5) {
          scroller.scrollTop = coarse;
        }
      }
      return false;
    }

    return {
      view,
      getScrollElement: () => view.scrollDOM,
      getContentElement: () => view.contentDOM,
      getValue: () => view.state.doc.toString(),
      setValue(text) {
        const next = String(text || '');
        if (next === view.state.doc.toString()) return;
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: next },
          selection: { anchor: 0 },
        });
      },
      getSelectionOffsets() {
        const main = view.state.selection.main;
        return { start: main.from, end: main.to, head: main.head };
      },
      setSelectionOffsets(start, end) {
        const max = view.state.doc.length;
        const s = Math.max(0, Math.min(max, start));
        const e = Math.max(0, Math.min(max, end !== undefined ? end : s));
        view.dispatch({
          selection: { anchor: s, head: e },
          scrollIntoView: true,
        });
      },
      insertText(replacement, selStart = null, selEnd = null, newSelStartOffset = null, newSelEndOffset = null) {
        const main = view.state.selection.main;
        const from = selStart !== null ? selStart : main.from;
        const to = selEnd !== null ? selEnd : main.to;
        const anchor = newSelStartOffset !== null ? from + newSelStartOffset : from + replacement.length;
        const head = newSelEndOffset !== null ? from + newSelEndOffset : anchor;
        view.dispatch({
          changes: { from, to, insert: replacement },
          selection: { anchor, head },
          scrollIntoView: true,
        });
        view.focus();
      },
      getCursorInfo() {
        const pos = view.state.selection.main.head;
        const line = view.state.doc.lineAt(pos);
        return { line: line.number, col: pos - line.from + 1, pos };
      },
      getTopVisibleLine() {
        const topPos = view.lineBlockAtHeight(view.scrollDOM.scrollTop).from;
        return view.state.doc.lineAt(topPos).number;
      },
      getTopVisiblePosition() {
        const scroller = view.scrollDOM;
        const st = scroller.scrollTop;
        const doc = view.state.doc;
        const totalLines = doc.lines;
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const topPad = getContentTopPadding();
        const docY = Math.max(0, st - topPad);
        const block = view.lineBlockAtHeight(docY);
        const startLine = doc.lineAt(block.from).number;
        const endLine = doc.lineAt(block.to).number;
        const lineSpan = Math.max(1, endLine - startLine + 1);
        const frac = block.height > 0 ? Math.max(0, Math.min(1, (docY - block.top) / block.height)) : 0;
        return {
          line: startLine + frac * lineSpan,
          scrollTop: st,
          maxScroll,
          totalLines,
        };
      },
      scrollToSourceLine(floatLine) {
        const scroller = view.scrollDOM;
        const doc = view.state.doc;
        const totalLines = doc.lines;
        const clamped = Math.max(1, Math.min(totalLines + 0.999, floatLine));
        const lineNum = Math.min(totalLines, Math.floor(clamped));
        const subFrac = Math.max(0, clamped - lineNum);
        const lineFrom = doc.line(lineNum).from;
        const block = view.lineBlockAt(lineFrom);
        const startLine = doc.lineAt(block.from).number;
        const endLine = doc.lineAt(block.to).number;
        const lineSpan = Math.max(1, endLine - startLine + 1);
        const blockFrac = lineSpan > 1
          ? Math.max(0, Math.min(1, (clamped - startLine) / lineSpan))
          : subFrac;
        const topPad = getContentTopPadding();
        const target = Math.max(0, block.top + topPad + blockFrac * block.height);
        scroller.scrollTop = target;
        return target;
      },
      getLineOffsetTop(lineNum) {
        const clamped = Math.max(1, Math.min(lineNum, view.state.doc.lines));
        const lineFrom = view.state.doc.line(clamped).from;
        return view.lineBlockAt(lineFrom).top + getContentTopPadding();
      },
      scrollToLine(lineNum, focus = true) {
        const clamped = Math.max(1, Math.min(lineNum, view.state.doc.lines));
        const lineFrom = view.state.doc.line(clamped).from;
        const targetTop = Math.max(
          0,
          view.lineBlockAt(lineFrom).top + getContentTopPadding() - view.scrollDOM.clientHeight * 0.25
        );
        view.dispatch({ selection: { anchor: lineFrom } });
        view.scrollDOM.scrollTop = targetTop;
        if (focus) view.focus();
      },
      keepCaretCentered() {
        if (caretCenterRaf) {
          cancelAnimationFrame(caretCenterRaf);
          caretCenterRaf = 0;
        }
        view.requestMeasure({
          key: 'folio-typewriter-center',
          read: readCenterMeasurement,
          write(m) {
            const centered = applyCenterMeasurement(m, true);
            if (m && !centered) {
              caretCenterRaf = requestAnimationFrame(() => {
                caretCenterRaf = 0;
                applyCenterMeasurement(readCenterMeasurement(), false);
              });
            }
          },
        });
      },
      setLivePreview(enabled) {
        liveEnabled = Boolean(enabled);
        hostEl.classList.toggle('is-live-preview', liveEnabled);
        view.dispatch({
          effects: [
            liveCompartment.reconfigure(liveEnabled ? liveExtensions : []),
            setLiveEnabledEffect.of(liveEnabled),
          ],
        });
      },
      isLivePreview: () => liveEnabled,
      setOptions(next = {}) {
        if (next.tabSize !== undefined) {
          tabSize = Number(next.tabSize) === 4 ? 4 : 2;
          view.dispatch({ effects: tabSizeCompartment.reconfigure(EditorState.tabSize.of(tabSize)) });
        }
        if (next.autoPair !== undefined) autoPair = Boolean(next.autoPair);
        if (next.smartEnter !== undefined) smartEnter = Boolean(next.smartEnter);
      },
      focus: () => view.focus(),
      refreshLive() {
        if (liveEnabled) {
          view.dispatch({ effects: setLiveEnabledEffect.of(true) });
        }
      },
      destroy: () => view.destroy(),
    };
  }

  global.MdCm6Plugin = {
    createLiveView,
  };
})(typeof window !== 'undefined' ? window : globalThis);
