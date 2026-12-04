/**
 * js/editor.js — Typora-grade Markdown editor controller (CM6 Live Preview + Textarea fallback),
 * shortcuts, smart lists, & Find/Replace.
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

  function createEditorController(textarea, callbacks = {}) {
    if (!textarea) throw new Error('Editor textarea element is required');

    const hostEl = callbacks.hostEl || null;
    const cmAvailable = Boolean(hostEl && global.MdCm6Plugin && typeof global.MdCm6Plugin.createLiveView === 'function');

    let typewriterEnabled = false;
    let livePreviewEnabled = callbacks.livePreview !== false;
    let findMatches = [];
    let currentMatchIdx = -1;
    const options = {
      tabSize: 2,
      autoPair: true,
      smartEnter: true,
    };

    let cmCtrl = null;
    if (cmAvailable) {
      cmCtrl = global.MdCm6Plugin.createLiveView(hostEl, {
        initialValue: textarea.value || '',
        placeholder: textarea.getAttribute('placeholder') || '',
        livePreview: livePreviewEnabled,
        tabSize: options.tabSize,
        autoPair: options.autoPair,
        smartEnter: options.smartEnter,
        getAssetContext: callbacks.getAssetContext,
        onInput(val) {
          if (typeof callbacks.onInput === 'function') callbacks.onInput(val);
        },
        onCursorChange(info) {
          if (typeof callbacks.onCursorChange === 'function') callbacks.onCursorChange(info);
          if (typewriterEnabled && cmCtrl && !info?.isPointerDrag) cmCtrl.keepCaretCentered();
        },
        onGeometryChange: callbacks.onGeometryChange,
        onImagePaste: callbacks.onImagePaste,
      });
      textarea.hidden = true;
      hostEl.hidden = false;
    } else if (hostEl) {
      hostEl.hidden = true;
      textarea.hidden = false;
    }

    function getValue() {
      return cmCtrl ? cmCtrl.getValue() : textarea.value;
    }

    function setValue(text) {
      const str = String(text || '');
      if (cmCtrl) {
        cmCtrl.setValue(str);
      } else {
        textarea.value = str;
      }
      updateCursorStatus();
    }

    function getSelectionOffsets() {
      if (cmCtrl) return cmCtrl.getSelectionOffsets();
      return {
        start: textarea.selectionStart || 0,
        end: textarea.selectionEnd || 0,
        head: textarea.selectionEnd || 0,
      };
    }

    function setSelectionOffsets(start, end) {
      if (cmCtrl) {
        cmCtrl.setSelectionOffsets(start, end);
      } else {
        textarea.focus();
        textarea.setSelectionRange(start, end !== undefined ? end : start);
      }
    }

    function notifyChange() {
      if (typeof callbacks.onInput === 'function') {
        callbacks.onInput(getValue());
      }
      updateCursorStatus();
    }

    function getCursorInfo() {
      if (cmCtrl) return cmCtrl.getCursorInfo();
      const pos = textarea.selectionStart || 0;
      const before = textarea.value.slice(0, pos);
      const lines = before.split('\n');
      return { line: lines.length, col: lines[lines.length - 1].length + 1, pos };
    }

    function updateCursorStatus() {
      const info = getCursorInfo();
      if (typeof callbacks.onCursorChange === 'function') {
        callbacks.onCursorChange(info);
      }
      if (typewriterEnabled) {
        keepCaretCentered();
      }
    }

    function getTopVisibleLine() {
      if (cmCtrl) return cmCtrl.getTopVisibleLine();
      const style = getComputedStyle(textarea);
      const lineHeight = parseFloat(style.lineHeight) || 24;
      const padTop = parseFloat(style.paddingTop) || 0;
      const approxLine = Math.floor(Math.max(0, textarea.scrollTop - padTop) / lineHeight) + 1;
      return Math.max(1, approxLine);
    }

    function scrollToLine(lineNum, focus = true) {
      if (cmCtrl) {
        cmCtrl.scrollToLine(lineNum, focus);
        updateCursorStatus();
        return;
      }
      const lines = textarea.value.split('\n');
      const clamped = Math.max(1, Math.min(lineNum, lines.length));
      let offset = 0;
      for (let i = 0; i < clamped - 1; i++) {
        offset += lines[i].length + 1;
      }
      if (focus) textarea.focus();
      textarea.setSelectionRange(offset, offset);

      const style = getComputedStyle(textarea);
      const lineHeight = parseFloat(style.lineHeight) || 24;
      const padTop = parseFloat(style.paddingTop) || 0;
      const targetY = Math.max(0, (clamped - 1) * lineHeight + padTop - textarea.clientHeight * 0.25);
      textarea.scrollTop = targetY;
      updateCursorStatus();
    }

    function keepCaretCentered() {
      if (cmCtrl) {
        cmCtrl.keepCaretCentered();
        return;
      }
      if (textarea.clientHeight <= 0) return;
      const { line } = getCursorInfo();
      const style = getComputedStyle(textarea);
      const lineHeight = parseFloat(style.lineHeight) || 24;
      const padTop = parseFloat(style.paddingTop) || 0;
      const caretY = (line - 1) * lineHeight + padTop + lineHeight * 0.5;
      const maxScroll = Math.max(0, textarea.scrollHeight - textarea.clientHeight);
      const desired = Math.max(0, Math.min(maxScroll, caretY - textarea.clientHeight * 0.45));
      if (Math.abs(textarea.scrollTop - desired) > 2) {
        textarea.scrollTop = desired;
      }
    }

    function insertText(replacement, selStart = null, selEnd = null, newSelOffsetStart = null, newSelOffsetEnd = null) {
      if (cmCtrl) {
        cmCtrl.insertText(replacement, selStart, selEnd, newSelOffsetStart, newSelOffsetEnd);
        return;
      }
      textarea.focus();
      const start = selStart !== null ? selStart : textarea.selectionStart;
      const end = selEnd !== null ? selEnd : textarea.selectionEnd;
      textarea.setSelectionRange(start, end);

      let inserted = false;
      try {
        inserted = document.execCommand('insertText', false, replacement);
      } catch (_) {
        inserted = false;
      }
      if (!inserted) {
        textarea.setRangeText(replacement, start, end, 'end');
      }

      if (newSelOffsetStart !== null) {
        const s = start + newSelOffsetStart;
        const e = start + (newSelOffsetEnd !== null ? newSelOffsetEnd : newSelOffsetStart);
        textarea.setSelectionRange(s, e);
      }
      notifyChange();
    }

    function wrapSelection(prefix, suffix, placeholderText = 'text') {
      const { start, end } = getSelectionOffsets();
      const selected = getValue().slice(start, end);
      if (selected) {
        insertText(`${prefix}${selected}${suffix}`, start, end, prefix.length, prefix.length + selected.length);
      } else {
        insertText(`${prefix}${placeholderText}${suffix}`, start, end, prefix.length, prefix.length + placeholderText.length);
      }
    }

    function toggleLinePrefix(prefix, replacePattern = null) {
      const val = getValue();
      const { start, end } = getSelectionOffsets();
      const lineStart = val.lastIndexOf('\n', start - 1) + 1;
      let lineEnd = val.indexOf('\n', end);
      if (lineEnd === -1) lineEnd = val.length;

      const block = val.slice(lineStart, lineEnd);
      const lines = block.split('\n');
      const allHave = lines.every((l) => l.startsWith(prefix));
      const updated = lines
        .map((l) => {
          if (allHave) return l.slice(prefix.length);
          const cleaned = replacePattern ? l.replace(replacePattern, '') : l;
          return `${prefix}${cleaned}`;
        })
        .join('\n');

      insertText(updated, lineStart, lineEnd, 0, updated.length);
    }

    function applyFormat(action) {
      const { start, end } = getSelectionOffsets();
      const sel = getValue().slice(start, end);

      switch (action) {
        case 'bold':
          wrapSelection('**', '**', 'Bold text');
          break;
        case 'italic':
          wrapSelection('*', '*', 'Italic text');
          break;
        case 'strike':
          wrapSelection('~~', '~~', 'Strikethrough');
          break;
        case 'inlineCode':
          wrapSelection('`', '`', 'code');
          break;
        case 'codeBlock': {
          const inner = sel || '// Write code here';
          const block = `\n\`\`\`javascript\n${inner}\n\`\`\`\n`;
          insertText(block, start, end, 4, 14);
          break;
        }
        case 'h1':
          toggleLinePrefix('# ', /^#{1,6}\s+/);
          break;
        case 'h2':
          toggleLinePrefix('## ', /^#{1,6}\s+/);
          break;
        case 'h3':
          toggleLinePrefix('### ', /^#{1,6}\s+/);
          break;
        case 'quote':
          toggleLinePrefix('> ');
          break;
        case 'ul':
          toggleLinePrefix('- ');
          break;
        case 'ol': {
          const val = getValue();
          const lineStart = val.lastIndexOf('\n', start - 1) + 1;
          let lineEnd = val.indexOf('\n', end);
          if (lineEnd === -1) lineEnd = val.length;
          const lines = val.slice(lineStart, lineEnd).split('\n');
          const updated = lines.map((l, idx) => `${idx + 1}. ${l.replace(/^\d+\.\s+/, '')}`).join('\n');
          insertText(updated, lineStart, lineEnd, 0, updated.length);
          break;
        }
        case 'task':
          toggleLinePrefix('- [ ] ');
          break;
        case 'link': {
          if (sel) {
            insertText(`[${sel}](https://)`, start, end, sel.length + 3, sel.length + 11);
          } else {
            insertText('[Link title](https://)', start, end, 1, 11);
          }
          break;
        }
        case 'table': {
          const tpl = '\n| Col 1 | Col 2 | Col 3 |\n| :--- | :--- | :--- |\n| Cell | Cell | Cell |\n';
          insertText(tpl, start, end, 3, 8);
          break;
        }
        case 'math': {
          const inner = sel || 'E = mc^2';
          const tpl = `\n$$\n${inner}\n$$\n`;
          insertText(tpl, start, end, 4, 4 + inner.length);
          break;
        }
        case 'mermaid': {
          const tpl = '\n```mermaid\ngraph LR\n  A[Start] --> B[Process]\n  B --> C[Done]\n```\n';
          insertText(tpl, start, end, 12, tpl.length - 5);
          break;
        }
        case 'hr':
          insertText('\n---\n', start, end, 5, 5);
          break;
        default:
          break;
      }
    }

    function handleTab(shiftKey) {
      const val = textarea.value;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const indent = ' '.repeat(options.tabSize);

      if (start === end && !shiftKey) {
        insertText(indent, start, end, indent.length, indent.length);
        return;
      }

      const lineStart = val.lastIndexOf('\n', start - 1) + 1;
      let lineEnd = val.indexOf('\n', end);
      if (lineEnd === -1) lineEnd = val.length;
      const lines = val.slice(lineStart, lineEnd).split('\n');
      const dedentRe = new RegExp(`^(?:\t| {1,${options.tabSize}})`);

      const transformed = lines.map((line) => {
        if (shiftKey) return line.replace(dedentRe, '');
        return indent + line;
      });
      const result = transformed.join('\n');
      insertText(result, lineStart, lineEnd, 0, result.length);
    }

    function handleSmartEnter(e) {
      if (!options.smartEnter) return false;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      if (start !== end) return false;

      const val = textarea.value;
      const lineStart = val.lastIndexOf('\n', start - 1) + 1;
      const currentLine = val.slice(lineStart, start);

      let m = currentLine.match(/^(\s*)([-*])\s+\[([ xX])\]\s*(.*)$/);
      if (m) {
        e.preventDefault();
        if (!m[4].trim()) insertText('\n', lineStart, start, 1, 1);
        else insertText(`\n${m[1]}${m[2]} [ ] `, start, start, m[1].length + m[2].length + 6, m[1].length + m[2].length + 6);
        return true;
      }
      m = currentLine.match(/^(\s*)([-*+])\s+(.*)$/);
      if (m) {
        e.preventDefault();
        if (!m[3].trim()) insertText('\n', lineStart, start, 1, 1);
        else {
          const cont = `\n${m[1]}${m[2]} `;
          insertText(cont, start, start, cont.length, cont.length);
        }
        return true;
      }
      m = currentLine.match(/^(\s*)(\d+)\.\s+(.*)$/);
      if (m) {
        e.preventDefault();
        if (!m[3].trim()) insertText('\n', lineStart, start, 1, 1);
        else {
          const cont = `\n${m[1]}${Number(m[2]) + 1}. `;
          insertText(cont, start, start, cont.length, cont.length);
        }
        return true;
      }
      m = currentLine.match(/^(\s*>\s?)(.*)$/);
      if (m) {
        e.preventDefault();
        if (!m[2].trim()) insertText('\n', lineStart, start, 1, 1);
        else {
          const cont = `\n${m[1]}`;
          insertText(cont, start, start, cont.length, cont.length);
        }
        return true;
      }
      return false;
    }

    function handleAutoPair(e) {
      if (!options.autoPair) return false;
      const close = PAIR_MAP[e.key];
      if (!close) return false;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const val = textarea.value;

      if (start !== end) {
        e.preventDefault();
        const sel = val.slice(start, end);
        insertText(`${e.key}${sel}${close}`, start, end, 1, 1 + sel.length);
        return true;
      }
      if (e.key === close && val[start] === close) {
        e.preventDefault();
        textarea.setSelectionRange(start + 1, start + 1);
        return true;
      }
      const nextChar = val[start] || '';
      if (!nextChar || /[\s)\]}\n.,;:]/.test(nextChar)) {
        e.preventDefault();
        insertText(`${e.key}${close}`, start, end, 1, 1);
        return true;
      }
      return false;
    }

    // --- Find & Replace ---
    const findBar = document.getElementById('find-bar');
    const findInput = document.getElementById('find-input');
    const replaceInput = document.getElementById('replace-input');
    const replaceRow = document.getElementById('replace-row');
    const findCountEl = document.getElementById('find-count');
    const findCaseBtn = document.getElementById('btn-find-case');
    const findRegexBtn = document.getElementById('btn-find-regex');

    let findCaseSensitive = false;
    let findUseRegex = false;

    function buildSearchRegex(query) {
      if (!query) return null;
      const flags = findCaseSensitive ? 'g' : 'gi';
      try {
        if (findUseRegex) return new RegExp(query, flags);
        const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(escaped, flags);
      } catch (_) {
        return null;
      }
    }

    function recomputeMatches(selectFirst = false) {
      const q = findInput ? findInput.value : '';
      const text = getValue();
      findMatches = [];
      currentMatchIdx = -1;
      const re = buildSearchRegex(q);
      if (re && q) {
        let m;
        while ((m = re.exec(text)) !== null) {
          if (m[0].length === 0) {
            re.lastIndex++;
            continue;
          }
          findMatches.push({ start: m.index, end: m.index + m[0].length });
          if (findMatches.length >= 2000) break;
        }
      }
      if (selectFirst && findMatches.length > 0) selectMatch(0);
      else updateFindCounter();
    }

    function updateFindCounter() {
      if (!findCountEl) return;
      if (findMatches.length === 0) {
        findCountEl.textContent = '0/0';
      } else {
        findCountEl.textContent = `${currentMatchIdx + 1}/${findMatches.length}`;
      }
    }

    function selectMatch(idx) {
      if (findMatches.length === 0) {
        updateFindCounter();
        return;
      }
      currentMatchIdx = ((idx % findMatches.length) + findMatches.length) % findMatches.length;
      const match = findMatches[currentMatchIdx];
      setSelectionOffsets(match.start, match.end);
      if (!cmCtrl) {
        const beforeLines = textarea.value.slice(0, match.start).split('\n').length;
        const lh = parseFloat(getComputedStyle(textarea).lineHeight) || 24;
        textarea.scrollTop = Math.max(0, (beforeLines - 3) * lh);
      }
      updateFindCounter();
      if (findInput && document.activeElement !== findInput) {
        findInput.focus();
      }
    }

    function openFind(withReplace = false) {
      if (!findBar) return;
      findBar.hidden = false;
      if (replaceRow) replaceRow.hidden = !withReplace;
      const { start, end } = getSelectionOffsets();
      const sel = getValue().slice(start, end);
      if (sel && !sel.includes('\n') && findInput) {
        findInput.value = sel;
      }
      recomputeMatches(false);
      if (findInput) {
        findInput.focus();
        findInput.select();
      }
    }

    function closeFind() {
      if (findBar) findBar.hidden = true;
      if (cmCtrl) cmCtrl.focus();
      else textarea.focus();
    }

    function replaceOne() {
      if (findMatches.length === 0) return;
      if (currentMatchIdx < 0) {
        selectMatch(0);
        return;
      }
      const match = findMatches[currentMatchIdx];
      const rep = replaceInput ? replaceInput.value : '';
      insertText(rep, match.start, match.end, rep.length, rep.length);
      recomputeMatches(true);
    }

    function replaceAll() {
      const q = findInput ? findInput.value : '';
      const re = buildSearchRegex(q);
      if (!re || !q) return;
      const rep = replaceInput ? replaceInput.value : '';
      const cur = getValue();
      const newVal = cur.replace(re, rep);
      if (newVal !== cur) {
        insertText(newVal, 0, cur.length, 0, 0);
        recomputeMatches(false);
      }
    }

    function bindFindBar() {
      if (!findBar) return;
      if (findInput) {
        findInput.addEventListener('input', () => recomputeMatches(false));
        findInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            selectMatch(e.shiftKey ? currentMatchIdx - 1 : currentMatchIdx + 1);
          } else if (e.key === 'Escape') {
            closeFind();
          }
        });
      }
      if (replaceInput) {
        replaceInput.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') closeFind();
        });
      }
      document.getElementById('btn-find-prev')?.addEventListener('click', () => selectMatch(currentMatchIdx - 1));
      document.getElementById('btn-find-next')?.addEventListener('click', () => selectMatch(currentMatchIdx + 1));
      document.getElementById('btn-find-close')?.addEventListener('click', closeFind);
      document.getElementById('btn-toggle-replace')?.addEventListener('click', () => {
        if (replaceRow) replaceRow.hidden = !replaceRow.hidden;
      });
      document.getElementById('btn-replace-one')?.addEventListener('click', replaceOne);
      document.getElementById('btn-replace-all')?.addEventListener('click', replaceAll);
      findCaseBtn?.addEventListener('click', () => {
        findCaseSensitive = !findCaseSensitive;
        findCaseBtn.classList.toggle('is-active', findCaseSensitive);
        recomputeMatches(false);
      });
      findRegexBtn?.addEventListener('click', () => {
        findUseRegex = !findUseRegex;
        findRegexBtn.classList.toggle('is-active', findUseRegex);
        recomputeMatches(false);
      });
    }

    function handleFormatShortcuts(e) {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod || e.altKey) return false;
      const k = e.key.toLowerCase();
      if (k === 'b') { e.preventDefault(); applyFormat('bold'); return true; }
      if (k === 'i') { e.preventDefault(); applyFormat('italic'); return true; }
      if (k === 'e') { e.preventDefault(); applyFormat('inlineCode'); return true; }
      if (k === 'k') {
        const sel = getSelectionOffsets();
        if (sel.start !== sel.end) {
          e.preventDefault();
          applyFormat('link');
          return true;
        }
        return false;
      }
      if (k === 'f') { e.preventDefault(); openFind(false); return true; }
      if (k === 'h') { e.preventDefault(); openFind(true); return true; }
      if (/^[1-6]$/.test(k)) {
        e.preventDefault();
        toggleLinePrefix(`${'#'.repeat(Number(k))} `, /^#{1,6}\s+/);
        return true;
      }
      return false;
    }

    if (hostEl) {
      hostEl.addEventListener('keydown', (e) => {
        if (!cmCtrl) return;
        handleFormatShortcuts(e);
      });
    }

    // Fallback textarea event bindings (when CM6 is absent)
    textarea.addEventListener('input', () => {
      if (!cmCtrl) notifyChange();
    });
    textarea.addEventListener('click', () => {
      if (!cmCtrl) updateCursorStatus();
    });
    textarea.addEventListener('keyup', (e) => {
      if (!cmCtrl && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
        updateCursorStatus();
      }
    });

    textarea.addEventListener('keydown', (e) => {
      if (cmCtrl) return;
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === 'Tab') {
        e.preventDefault();
        handleTab(e.shiftKey);
        return;
      }
      if (e.key === 'Enter' && !mod && !e.altKey) {
        if (handleSmartEnter(e)) return;
      }
      if (handleFormatShortcuts(e)) return;
      if (!mod && !e.altKey) {
        handleAutoPair(e);
      }
    });

    textarea.addEventListener('paste', (e) => {
      if (cmCtrl) return;
      const items = e.clipboardData?.items;
      if (!items || typeof callbacks.onImagePaste !== 'function') return;
      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            callbacks.onImagePaste(file);
            return;
          }
        }
      }
    });

    document.querySelectorAll('[data-format]').forEach((btn) => {
      btn.addEventListener('click', () => applyFormat(btn.dataset.format));
    });

    bindFindBar();

    return {
      insertText,
      applyFormat,
      getCursorInfo,
      getTopVisibleLine,
      scrollToLine,
      keepCaretCentered,
      openFind,
      closeFind,
      hasSelection() {
        const s = getSelectionOffsets();
        return s.start !== s.end;
      },
      isFocused() {
        const ae = document.activeElement;
        if (cmCtrl && hostEl) return hostEl.contains(ae);
        return ae === textarea;
      },
      getScrollElement() {
        return cmCtrl ? cmCtrl.getScrollElement() : textarea;
      },
      getContentElement() {
        return cmCtrl && typeof cmCtrl.getContentElement === 'function' ? cmCtrl.getContentElement() : textarea;
      },
      getTopVisiblePosition() {
        if (cmCtrl && typeof cmCtrl.getTopVisiblePosition === 'function') {
          return cmCtrl.getTopVisiblePosition();
        }
        const st = textarea.scrollTop;
        const maxScroll = Math.max(0, textarea.scrollHeight - textarea.clientHeight);
        const style = getComputedStyle(textarea);
        const lh = parseFloat(style.lineHeight) || 24;
        const padTop = parseFloat(style.paddingTop) || 0;
        const totalLines = Math.max(1, textarea.value.split('\n').length);
        const rawLine = Math.max(0, st - padTop) / lh + 1;
        return {
          line: Math.max(1, Math.min(totalLines + 0.999, rawLine)),
          scrollTop: st,
          maxScroll,
          totalLines,
        };
      },
      scrollToSourceLine(floatLine) {
        if (cmCtrl && typeof cmCtrl.scrollToSourceLine === 'function') {
          return cmCtrl.scrollToSourceLine(floatLine);
        }
        const lines = textarea.value.split('\n');
        const clamped = Math.max(1, Math.min(lines.length + 0.999, floatLine));
        const style = getComputedStyle(textarea);
        const lh = parseFloat(style.lineHeight) || 24;
        const padTop = parseFloat(style.paddingTop) || 0;
        const target = Math.max(0, (clamped - 1) * lh + padTop);
        textarea.scrollTop = target;
        return target;
      },
      getLineOffsetTop(lineNum) {
        if (cmCtrl) return cmCtrl.getLineOffsetTop(lineNum);
        return null;
      },
      setLivePreview(enabled) {
        livePreviewEnabled = Boolean(enabled);
        if (cmCtrl) cmCtrl.setLivePreview(livePreviewEnabled);
      },
      isLivePreview: () => (cmCtrl ? cmCtrl.isLivePreview() : false),
      refreshLive() {
        if (cmCtrl) cmCtrl.refreshLive();
      },
      setTypewriter(enabled) {
        typewriterEnabled = Boolean(enabled);
        textarea.classList.toggle('is-typewriter', typewriterEnabled);
        if (hostEl) hostEl.classList.toggle('is-typewriter', typewriterEnabled);
        if (typewriterEnabled) keepCaretCentered();
      },
      isTypewriter: () => typewriterEnabled,
      setOptions(next = {}) {
        if (next.tabSize !== undefined) {
          const ts = Number(next.tabSize) === 4 ? 4 : 2;
          options.tabSize = ts;
          textarea.style.tabSize = String(ts);
        }
        if (next.autoPair !== undefined) options.autoPair = Boolean(next.autoPair);
        if (next.smartEnter !== undefined) options.smartEnter = Boolean(next.smartEnter);
        if (cmCtrl) cmCtrl.setOptions(options);
      },
      getOptions: () => ({ ...options, livePreview: livePreviewEnabled }),
      setValue,
      getValue,
    };
  }

  /**
   * Section-aligned bidirectional scroll synchronization shared by main workbench and Folio Slip.
   * Aligns source line numbers directly against rendered [data-source-line] block offsets in preview,
   * eliminating drift caused by CodeMirror 6 lazy offscreen height estimation.
   */
  function createSplitScrollSync(config = {}) {
    const editorCtrl = config.editorCtrl;
    const getPreviewEl = typeof config.getPreviewEl === 'function' ? config.getPreviewEl : () => null;
    const isEnabled = typeof config.isEnabled === 'function' ? config.isEnabled : () => true;
    const onPreviewScrollExtra = typeof config.onPreviewScrollExtra === 'function' ? config.onPreviewScrollExtra : null;
    const onAfterRebuild = typeof config.onAfterRebuild === 'function' ? config.onAfterRebuild : null;

    let pvAnchors = [];
    let rebuildRaf = 0;
    let editorRafPending = false;
    let previewRafPending = false;
    let activeDriver = null; // 'editor' | 'preview' | null
    let driverResetTimer = null;
    let ignoreEditorUntil = 0;
    let ignorePreviewUntil = 0;
    let pendingPreviewTargetLine = null;
    let pendingPreviewSettleUntil = 0;
    let settleRaf = 0;

    function setDriver(driver) {
      activeDriver = driver;
      clearTimeout(driverResetTimer);
      if (driver) {
        driverResetTimer = setTimeout(() => {
          activeDriver = null;
        }, 420);
      }
    }

    function rebuildAnchors() {
      const preview = getPreviewEl();
      if (!preview) return;

      const previewRect = preview.getBoundingClientRect();
      const pvScrollTop = preview.scrollTop;
      const pvPadTop = parseFloat(getComputedStyle(preview).paddingTop) || 0;
      const topBreathing = Math.min(12, pvPadTop);

      if (onAfterRebuild) {
        onAfterRebuild(preview, previewRect, pvScrollTop);
      }

      if (preview.clientWidth <= 0 || preview.clientHeight <= 0) {
        pvAnchors = [];
        return;
      }

      const maxPvScroll = Math.max(0, preview.scrollHeight - preview.clientHeight);
      const rawText = editorCtrl ? editorCtrl.getValue() : '';
      const totalLines = Math.max(1, rawText.split('\n').length);

      if (maxPvScroll <= 0) {
        pvAnchors = [
          { line: 1, pvY: 0 },
          { line: totalLines + 1, pvY: 0 },
        ];
        return;
      }

      const blockEls = Array.from(preview.querySelectorAll('[data-source-line]'));
      const anchors = [{ line: 1, pvY: 0 }];
      let lastLine = 1;

      for (const el of blockEls) {
        const lineNum = Number(el.dataset.sourceLine || 0);
        if (lineNum <= 1 || lineNum <= lastLine || lineNum > totalLines) continue;
        const rawPvY = el.getBoundingClientRect().top - previewRect.top + pvScrollTop;
        const pvY = Math.max(0, Math.min(maxPvScroll, rawPvY - topBreathing));
        const prev = anchors[anchors.length - 1];
        if (pvY > prev.pvY) {
          anchors.push({ line: lineNum, pvY });
          lastLine = lineNum;
        }
      }

      const tail = anchors[anchors.length - 1];
      if (totalLines + 1 > tail.line && maxPvScroll > tail.pvY) {
        anchors.push({ line: totalLines + 1, pvY: maxPvScroll });
      } else if (anchors.length > 1) {
        tail.line = Math.max(tail.line, totalLines + 1);
        tail.pvY = maxPvScroll;
      } else {
        anchors.push({ line: totalLines + 1, pvY: maxPvScroll });
      }

      pvAnchors = anchors;
    }

    function scheduleRebuild() {
      if (rebuildRaf) cancelAnimationFrame(rebuildRaf);
      rebuildRaf = requestAnimationFrame(() => {
        rebuildRaf = 0;
        rebuildAnchors();
      });
    }

    function interpolate(value, fromKey, toKey) {
      if (!pvAnchors || pvAnchors.length < 2) return null;
      const first = pvAnchors[0];
      const last = pvAnchors[pvAnchors.length - 1];
      if (value <= first[fromKey]) return first[toKey];
      if (value >= last[fromKey]) return last[toKey];

      let lo = 0;
      let hi = pvAnchors.length - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (pvAnchors[mid][fromKey] <= value) lo = mid;
        else hi = mid;
      }
      const a = pvAnchors[lo];
      const b = pvAnchors[hi];
      const span = b[fromKey] - a[fromKey];
      if (span <= 0) return a[toKey];
      const frac = Math.max(0, Math.min(1, (value - a[fromKey]) / span));
      return a[toKey] + (b[toKey] - a[toKey]) * frac;
    }

    function onEditorScroll() {
      if (!isEnabled() || activeDriver === 'preview') return;
      if (performance.now() < ignoreEditorUntil) return;
      if (editorRafPending) return;

      editorRafPending = true;
      requestAnimationFrame(() => {
        editorRafPending = false;
        if (!isEnabled() || activeDriver === 'preview') return;
        if (performance.now() < ignoreEditorUntil) return;

        const preview = getPreviewEl();
        if (!preview || !editorCtrl) return;
        if (pvAnchors.length < 2) rebuildAnchors();

        const pos = editorCtrl.getTopVisiblePosition();
        const maxPv = Math.max(0, preview.scrollHeight - preview.clientHeight);
        let targetPv;
        if (pos.scrollTop <= 1) {
          targetPv = 0;
        } else if (pos.maxScroll > 0 && pos.scrollTop >= pos.maxScroll - 2) {
          targetPv = maxPv;
        } else {
          const mapped = interpolate(pos.line, 'line', 'pvY');
          if (mapped !== null) {
            targetPv = Math.round(mapped);
          } else {
            targetPv = pos.maxScroll > 0 ? Math.round((pos.scrollTop / pos.maxScroll) * maxPv) : 0;
          }
        }

        targetPv = Math.max(0, Math.min(maxPv, targetPv));
        if (Math.abs(preview.scrollTop - targetPv) >= 1) {
          ignorePreviewUntil = performance.now() + 180;
          preview.scrollTop = targetPv;
        }
      });
    }

    function applyTargetLineToEditor(floatLine, editorScrollEl) {
      if (!editorCtrl || !editorScrollEl) return;
      ignoreEditorUntil = performance.now() + 200;
      const before = editorScrollEl.scrollTop;
      const targetTop = editorCtrl.scrollToSourceLine(floatLine);
      if (Math.abs(before - targetTop) >= 1) {
        ignoreEditorUntil = performance.now() + 200;
      }
    }

    function onPreviewScroll() {
      if (previewRafPending) return;
      previewRafPending = true;
      requestAnimationFrame(() => {
        previewRafPending = false;
        if (onPreviewScrollExtra) onPreviewScrollExtra();

        if (!isEnabled() || activeDriver === 'editor') return;
        if (performance.now() < ignorePreviewUntil) return;

        const preview = getPreviewEl();
        const editorScrollEl = editorCtrl ? editorCtrl.getScrollElement() : null;
        if (!preview || !editorScrollEl) return;
        if (pvAnchors.length < 2) rebuildAnchors();

        const maxPv = Math.max(0, preview.scrollHeight - preview.clientHeight);
        const maxEd = Math.max(0, editorScrollEl.scrollHeight - editorScrollEl.clientHeight);

        if (preview.scrollTop <= 1) {
          pendingPreviewTargetLine = null;
          if (editorScrollEl.scrollTop > 0) {
            ignoreEditorUntil = performance.now() + 180;
            editorScrollEl.scrollTop = 0;
          }
          return;
        }
        if (maxPv > 0 && preview.scrollTop >= maxPv - 2) {
          pendingPreviewTargetLine = null;
          if (Math.abs(editorScrollEl.scrollTop - maxEd) >= 1) {
            ignoreEditorUntil = performance.now() + 180;
            editorScrollEl.scrollTop = maxEd;
          }
          return;
        }

        const mappedLine = interpolate(preview.scrollTop, 'pvY', 'line');
        if (mappedLine === null) return;
        pendingPreviewTargetLine = mappedLine;
        pendingPreviewSettleUntil = performance.now() + 280;
        applyTargetLineToEditor(mappedLine, editorScrollEl);
      });
    }

    function handleEditorGeometryChange() {
      if (activeDriver === 'preview' && pendingPreviewTargetLine !== null && performance.now() < pendingPreviewSettleUntil) {
        if (settleRaf) cancelAnimationFrame(settleRaf);
        settleRaf = requestAnimationFrame(() => {
          settleRaf = 0;
          if (activeDriver !== 'preview' || pendingPreviewTargetLine === null) return;
          const editorScrollEl = editorCtrl ? editorCtrl.getScrollElement() : null;
          if (editorScrollEl) {
            applyTargetLineToEditor(pendingPreviewTargetLine, editorScrollEl);
          }
        });
      }
    }

    function bind() {
      const preview = getPreviewEl();
      const editorScrollEl = editorCtrl ? editorCtrl.getScrollElement() : null;

      if (preview) {
        preview.addEventListener('load', (e) => {
          if (e.target && e.target.tagName === 'IMG') scheduleRebuild();
        }, true);
        ['wheel', 'pointerdown', 'touchstart'].forEach((evt) => {
          preview.addEventListener(evt, () => setDriver('preview'), { passive: true });
        });
        preview.addEventListener('scroll', onPreviewScroll, { passive: true });
      }

      if (editorScrollEl) {
        ['wheel', 'pointerdown', 'touchstart', 'keydown'].forEach((evt) => {
          editorScrollEl.addEventListener(evt, () => setDriver('editor'), { passive: true });
        });
        editorScrollEl.addEventListener('scroll', onEditorScroll, { passive: true });
      }

      if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(() => scheduleRebuild());
        if (editorScrollEl) ro.observe(editorScrollEl);
        if (preview) ro.observe(preview);
      }
    }

    return {
      bind,
      rebuildAnchors,
      scheduleRebuild,
      setDriver,
      handleEditorGeometryChange,
    };
  }

  global.MdEditor = { createEditorController, createSplitScrollSync };
})(typeof window !== 'undefined' ? window : globalThis);
