/**
 * js/app.js — Typora-grade Folio workbench orchestrator.
 */
(function (global) {
  'use strict';

  const DEFAULT_DRAFT = `---
title: Folio Workspace Guide
author: EdgeAI Workbench
theme: Claude Light / Dimmed
tags: [Markdown, Typora-Grade, Offline-First]
---

# Folio Workspace Guide

Welcome to **Folio** — a lightweight, local-first Markdown workbench uniting workspace file management, live/split/reading views, KaTeX math, Mermaid diagrams, and per-panel theming.

> [!TIP]
> Press \`/\` or \`Ctrl+K\` to open the **Slash Command Palette** (e.g. \`/theme claude-dark\`, \`/split\`, \`/slip\`), press \`Ctrl+,\` for **Preferences**, or press \`Ctrl+P\` to jump between files.

## 1. Math & Typography (KaTeX)

Inline math: mass-energy equivalence $E = mc^2$ and Euler's identity $e^{i\\pi} + 1 = 0$.

Display math (Gaussian integral):

$$
\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}
$$

## 2. Mermaid Diagrams

\`\`\`mermaid
flowchart LR
  A[Markdown Source] --> B[marked v15 + KaTeX]
  B --> C[DOMPurify Sanitize]
  C --> D[highlight.js + Mermaid SVG]
  D --> E[Export HTML / Print PDF]
\`\`\`

## 3. Syntax Highlighting & One-Click Copy

\`\`\`javascript
// Syntax palette adapts automatically to your active theme (Claude Light / Dimmed, etc.)
function fibonacci(n) {
  if (n <= 1) return n;
  let a = 0, b = 1;
  for (let i = 2; i <= n; i++) [a, b] = [b, a + b];
  return b;
}
console.log('F(10) =', fibonacci(10));
\`\`\`

## 4. Interactive Checklists & Tables

Click any checkbox in Reading or Live Preview to toggle \`[ ]\` / \`[x]\` directly in source:

- [x] Direct local folder tree & atomic saves (\`Ctrl+S\`)
- [x] LaTeX math + Mermaid diagrams + syntax highlighting
- [ ] Press \`Ctrl+,\` to customize per-panel colors in **Appearance**
- [ ] Double-click any paragraph in Reading view to jump to its source line

| Shortcut | Action | Scope |
| :--- | :--- | :--- |
| \`/\` or \`Ctrl+K\` | Open Slash Command Palette (\`/command\`) | Global |
| \`Ctrl+P\` | Quick-open workspace files & commands | Global |
| \`Ctrl+,\` | Open Folio Preferences | Global |
| \`Ctrl+\\\` | Toggle Sidebar | Global |
| \`Ctrl+S\` | Save current file to disk | Server / Desktop |
| \`Ctrl+F\` / \`Ctrl+H\` | Find & Replace | Editor |
| \`Ctrl+B\` / \`Ctrl+I\` | Bold / Italic | Editor |

> [!NOTE]
> Launch \`Folio.exe\` or \`python server.py\` for full workspace indexing, search, and clipboard image uploads. Inspired by [Anthropic](https://www.anthropic.com).
`;

  const LS_KEYS = {
    draft: 'md_work_offline_draft_v2',
    lastFile: 'md_work_last_file_v2',
    layout: 'md_work_layout_v2',
    autosave: 'md_work_autosave_v2',
    settings: 'md_work_settings_v1',
  };

  const DEFAULT_SETTINGS = {
    defaultViewMode: 'split',
    autosave: false,
    autosaveDelay: 1500,
    autoReloadExternal: true,
    hibernateOnClose: true,
    livePreview: true,
    syncScroll: true,
    typewriter: false,
    focusMode: false,
    showFormatBar: true,
    editorFontSize: 14,
    tabSize: 2,
    autoPair: true,
    smartEnter: true,
  };

  const THEME_META = [
    { id: 'claude-light', label: 'Claude Light' },
    { id: 'claude-dark', label: 'Claude Dimmed' },
    { id: 'light', label: 'Paper White' },
    { id: 'dark', label: 'Graphite' },
    { id: 'sepia', label: 'Vellum' },
    { id: 'forest', label: 'Pine Ink' },
    { id: 'ocean', label: 'Abyssal' },
  ];

  const SETTINGS_TABS = {
    general: 'General',
    editor: 'Editor',
    typography: 'Typography',
    themes: 'Appearance',
    shortcuts: 'Commands',
  };

  const state = {
    serverMode: false,
    desktopMode: false,
    workspaceRoot: '',
    currentPath: null, // POSIX relative path when editing workspace file
    currentName: 'Untitled.md',
    diskMtime: null,
    dirty: false,
    autosave: false,
    viewMode: 'split', // split | preview | editor
    sidebarTab: 'files', // files | outline | search
    sidebarCollapsed: false,
    preZenSidebarCollapsed: null,
    syncScroll: true,
    focusMode: false,
    settingsTab: 'general',
    settings: { ...DEFAULT_SETTINGS },
    tree: [],
    collapsedDirs: new Set(),
    activeHeadings: [],
    layout: { sidebarWidth: 255, splitRatio: 0.5 },
  };

  let editorCtrl = null;
  let renderTimer = null;
  let autosaveTimer = null;
  let mermaidRenderSeq = 0;
  let activeScrollDriver = null; // 'editor' | 'preview' | null
  let ignoreEditorScrollUntil = 0;
  let ignorePreviewScrollUntil = 0;
  let editorRafPending = false;
  let previewRafPending = false;
  let anchorRebuildRaf = 0;
  let scrollAnchors = [];
  let cachedHeadingOffsets = [];
  let editorMirrorEl = null;
  let statPollTimer = null;
  let paletteItems = [];
  let paletteSelectedIdx = 0;

  const $ = (id) => document.getElementById(id);

  function showToast(message, type = 'info', duration = 2600) {
    const container = $('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('toast-leave');
      setTimeout(() => toast.remove(), 220);
    }, duration);
  }

  function loadSettings() {
    let loaded = null;
    try {
      const raw = localStorage.getItem(LS_KEYS.settings);
      if (raw) {
        loaded = JSON.parse(raw);
      } else {
        const legacyAutosave = localStorage.getItem(LS_KEYS.autosave) === '1';
        loaded = { autosave: legacyAutosave };
      }
    } catch (_) {
      loaded = {};
    }
    const merged = { ...DEFAULT_SETTINGS, ...(loaded && typeof loaded === 'object' ? loaded : {}) };
    merged.defaultViewMode = ['split', 'preview', 'editor'].includes(merged.defaultViewMode) ? merged.defaultViewMode : 'split';
    merged.autosave = Boolean(merged.autosave);
    merged.autosaveDelay = Math.max(500, Math.min(10000, Number(merged.autosaveDelay) || 1500));
    merged.autoReloadExternal = merged.autoReloadExternal !== false;
    merged.hibernateOnClose = merged.hibernateOnClose !== false;
    merged.livePreview = merged.livePreview !== false;
    merged.syncScroll = merged.syncScroll !== false;
    merged.typewriter = Boolean(merged.typewriter);
    merged.focusMode = Boolean(merged.focusMode);
    merged.showFormatBar = merged.showFormatBar !== false;
    merged.editorFontSize = Math.max(12, Math.min(20, Number(merged.editorFontSize) || 14));
    merged.tabSize = Number(merged.tabSize) === 4 ? 4 : 2;
    merged.autoPair = merged.autoPair !== false;
    merged.smartEnter = merged.smartEnter !== false;

    state.settings = merged;
    state.autosave = merged.autosave;
    state.syncScroll = merged.syncScroll;
    state.focusMode = merged.focusMode;
    state.viewMode = merged.defaultViewMode;
  }

  function saveSettings() {
    try {
      localStorage.setItem(LS_KEYS.settings, JSON.stringify(state.settings));
      localStorage.setItem(LS_KEYS.autosave, state.settings.autosave ? '1' : '0');
    } catch (_) {
      // ignore
    }
  }

  function syncSettingsUi() {
    const s = state.settings;
    const setChecked = (id, val) => { const el = $(id); if (el) el.checked = Boolean(val); };
    const setValue = (id, val) => { const el = $(id); if (el) el.value = String(val); };

    setValue('setting-default-view', s.defaultViewMode);
    setChecked('setting-autosave', s.autosave);
    setValue('setting-autosave-delay', s.autosaveDelay);
    setChecked('setting-auto-reload', s.autoReloadExternal);
    setChecked('setting-hibernate-on-close', s.hibernateOnClose);
    setChecked('setting-live-preview', s.livePreview);
    setChecked('setting-sync-scroll', s.syncScroll);
    setChecked('setting-typewriter', s.typewriter);
    setChecked('setting-focus-mode', s.focusMode);
    setChecked('setting-format-bar', s.showFormatBar);
    setValue('setting-editor-font-size', s.editorFontSize);
    const fontSizeVal = $('setting-editor-font-size-val');
    if (fontSizeVal) fontSizeVal.textContent = `${s.editorFontSize}px`;
    setValue('setting-tab-size', s.tabSize);
    setChecked('setting-auto-pair', s.autoPair);
    setChecked('setting-smart-enter', s.smartEnter);

    $('pill-live')?.classList.toggle('is-active', s.livePreview);
    $('pill-sync')?.classList.toggle('is-active', state.syncScroll);
    $('pill-autosave')?.classList.toggle('is-active', state.autosave);
    $('pill-typewriter')?.classList.toggle('is-active', s.typewriter);
    $('pill-zen')?.classList.toggle('is-active', state.focusMode);
    $('btn-zen')?.classList.toggle('is-active', state.focusMode);
    $('btn-zen')?.setAttribute('aria-pressed', state.focusMode ? 'true' : 'false');
  }

  function applySettings() {
    const s = state.settings;
    state.autosave = Boolean(s.autosave);
    state.syncScroll = Boolean(s.syncScroll);
    state.focusMode = Boolean(s.focusMode);

    document.documentElement.style.setProperty('--editor-font-size', `${s.editorFontSize}px`);
    const fmtBar = document.querySelector('.format-bar');
    if (fmtBar) fmtBar.hidden = !s.showFormatBar;

    document.body.classList.remove('focus-mode');
    document.body.classList.toggle('zen-mode', state.focusMode);

    if (editorCtrl) {
      editorCtrl.setLivePreview(s.livePreview);
      editorCtrl.setTypewriter(s.typewriter);
      editorCtrl.setOptions({
        tabSize: s.tabSize,
        autoPair: s.autoPair,
        smartEnter: s.smartEnter,
      });
    }

    if (state.desktopMode && global.MdApi?.setHibernateOnClose) {
      global.MdApi.setHibernateOnClose(s.hibernateOnClose).catch(() => {});
    }

    syncSettingsUi();
    scheduleAnchorRebuild();
  }

  function syncWorkspaceInputs() {
    const ws1 = $('workspace-path-input');
    const ws2 = $('settings-workspace-input');
    if (ws1) ws1.value = state.workspaceRoot;
    if (ws2) ws2.value = state.workspaceRoot;
  }

  function loadLayoutPrefs() {
    loadSettings();
    try {
      const raw = localStorage.getItem(LS_KEYS.layout);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.sidebarWidth) state.layout.sidebarWidth = Math.max(180, Math.min(440, Number(parsed.sidebarWidth)));
        if (parsed.splitRatio) state.layout.splitRatio = Math.max(0.25, Math.min(0.75, Number(parsed.splitRatio)));
        if (['split', 'preview', 'editor'].includes(parsed.viewMode)) state.viewMode = parsed.viewMode;
      }
    } catch (_) {
      // ignore
    }
    applyLayoutVars();
    applySettings();
  }

  function saveLayoutPrefs() {
    try {
      localStorage.setItem(
        LS_KEYS.layout,
        JSON.stringify({
          sidebarWidth: state.layout.sidebarWidth,
          splitRatio: state.layout.splitRatio,
          viewMode: state.viewMode,
        })
      );
      localStorage.setItem(LS_KEYS.autosave, state.autosave ? '1' : '0');
    } catch (_) {
      // ignore
    }
  }

  function applyLayoutVars() {
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--sidebar-width', `${state.layout.sidebarWidth}px`);
    rootStyle.setProperty('--split-ratio', `${(state.layout.splitRatio * 100).toFixed(2)}%`);

    const body = document.querySelector('.workspace-body');
    if (body) {
      body.classList.remove('view-split', 'view-editor', 'view-preview');
      body.classList.add(`view-${state.viewMode}`);
    }
    document.querySelectorAll('[data-view-mode]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.viewMode === state.viewMode);
    });
    const sidebar = $('sidebar');
    if (sidebar) sidebar.classList.toggle('is-collapsed', state.sidebarCollapsed);
    const resizerSide = $('resizer-sidebar');
    if (resizerSide) resizerSide.hidden = state.sidebarCollapsed;
  }

  function setDirty(isDirty) {
    state.dirty = Boolean(isDirty);
    const titleEl = $('doc-title');
    if (titleEl) {
      titleEl.textContent = state.currentPath || state.currentName;
    }
    const dirtyDot = $('doc-dirty-dot');
    if (dirtyDot) {
      dirtyDot.hidden = !state.dirty;
    }
    const saveBtn = $('btn-save');
    if (saveBtn) {
      saveBtn.classList.toggle('has-dirty', state.dirty);
    }
    document.title = `${state.dirty ? '● ' : ''}${state.currentName} — Folio`;
  }

  function updateWordAndReadingStats(text) {
    const str = String(text || '');
    const cjk = (str.match(/[\u4e00-\u9fa5]/g) || []).length;
    const latin = (str.replace(/[\u4e00-\u9fa5]/g, ' ').trim().match(/\b[A-Za-z0-9_'-]+\b/g) || []).length;
    const words = cjk + latin;
    const chars = str.length;
    const lines = str ? str.split('\n').length : 0;
    const minutes = Math.max(1, Math.ceil(words / 300));

    const wcEl = $('word-count');
    if (wcEl) wcEl.textContent = `${words} words · ${chars} chars · ${lines} lines · ~${minutes} min`;
  }

  async function renderMermaidBlocks() {
    const mermaidObj = global.mermaid;
    const preview = $('preview');
    if (!mermaidObj || !preview) return;
    const blocks = preview.querySelectorAll('.mermaid-block');
    if (blocks.length === 0) return;

    const seq = ++mermaidRenderSeq;
    const dark = global.MdThemes ? global.MdThemes.isPreviewDark() : false;
    try {
      mermaidObj.initialize({
        startOnLoad: false,
        theme: dark ? 'dark' : 'default',
        securityLevel: 'strict',
      });
    } catch (_) {
      // ignore re-init errors
    }

    for (let i = 0; i < blocks.length; i++) {
      if (seq !== mermaidRenderSeq) return;
      const el = blocks[i];
      const code = el.dataset.mermaidCode || '';
      const renderId = `md-mermaid-${seq}-${i}`;
      try {
        const res = await mermaidObj.render(renderId, code);
        if (seq !== mermaidRenderSeq) return;
        el.innerHTML = res.svg;
        el.classList.add('is-rendered');
      } catch (err) {
        el.innerHTML = `<pre class="mermaid-error">Mermaid syntax error: ${escapeText(err?.message || String(err))}\n\n${escapeText(code)}</pre>`;
      }
    }
    scheduleAnchorRebuild();
  }

  function escapeText(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function renderOutline(text) {
    const tocList = $('toc-list');
    if (!tocList || !global.MdParser) return;
    const headings = global.MdParser.extractHeadings(text);
    state.activeHeadings = headings;
    tocList.innerHTML = '';

    if (headings.length === 0) {
      tocList.innerHTML = '<li class="toc-empty">No headings in document</li>';
      return;
    }

    const minLevel = Math.min(...headings.map((h) => h.level));
    const frag = document.createDocumentFragment();
    headings.forEach((h) => {
      const li = document.createElement('li');
      const indent = Math.max(0, h.level - minLevel);
      li.className = `toc-item toc-level-${h.level}`;
      li.style.paddingLeft = `${12 + indent * 14}px`;

      const a = document.createElement('a');
      a.href = `#${h.id}`;
      a.dataset.headingId = h.id;
      a.textContent = h.text;
      a.title = h.text;
      a.addEventListener('click', (e) => {
        e.preventDefault();
        const target = $('preview')?.querySelector(`#${CSS.escape(h.id)}`);
        if (target) {
          activeScrollDriver = 'preview';
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
      li.appendChild(a);
      frag.appendChild(li);
    });
    tocList.appendChild(frag);
    updateTocScrollSpy();
  }

  function updatePreviewNow() {
    if (!editorCtrl || !global.MdParser) return;
    const text = editorCtrl.getValue();
    const preview = $('preview');
    if (!preview) return;

    try {
      const html = global.MdParser.parseMarkdown(text, {
        docPath: state.currentPath,
        serverMode: state.serverMode,
        rawUrlPrefix: global.MdApi ? global.MdApi.getRawAssetPrefix() : '/api/raw?path=',
      });
      preview.innerHTML = html;
      renderMermaidBlocks();
      renderOutline(text);
      scheduleAnchorRebuild();
    } catch (err) {
      preview.innerHTML = `<div class="md-alert md-alert-caution"><div class="md-alert-title">Render Error</div><div class="md-alert-body">${escapeText(err?.message || String(err))}</div></div>`;
    }
    updateWordAndReadingStats(text);
  }

  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(updatePreviewNow, 120);
  }

  function ensureEditorMirror() {
    if (editorMirrorEl) return editorMirrorEl;
    const div = document.createElement('div');
    div.id = 'editor-measure-mirror';
    div.setAttribute('aria-hidden', 'true');
    Object.assign(div.style, {
      position: 'fixed',
      top: '-99999px',
      left: '-99999px',
      visibility: 'hidden',
      pointerEvents: 'none',
      boxSizing: 'border-box',
      whiteSpace: 'pre-wrap',
      wordWrap: 'break-word',
      overflowWrap: 'break-word',
      overflow: 'hidden',
    });
    document.body.appendChild(div);
    editorMirrorEl = div;
    return div;
  }

  function scheduleAnchorRebuild() {
    if (anchorRebuildRaf) cancelAnimationFrame(anchorRebuildRaf);
    anchorRebuildRaf = requestAnimationFrame(() => {
      anchorRebuildRaf = 0;
      rebuildScrollAnchors();
    });
  }

  function rebuildScrollAnchors() {
    const preview = $('preview');
    const editorEl = editorCtrl ? editorCtrl.getScrollElement() : $('editor');
    if (!preview) return;

    const previewRect = preview.getBoundingClientRect();
    const pvScrollTop = preview.scrollTop;

    // Cache heading offsets for zero-thrash TOC scroll-spy
    const headingEls = Array.from(preview.querySelectorAll('h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]'));
    cachedHeadingOffsets = headingEls.map((h) => ({
      id: h.id,
      top: h.getBoundingClientRect().top - previewRect.top + pvScrollTop,
    }));
    updateTocScrollSpy();

    if (!editorEl || editorEl.clientWidth <= 0 || preview.clientWidth <= 0 || state.viewMode !== 'split') {
      scrollAnchors = [];
      return;
    }

    const maxEdScroll = Math.max(0, editorEl.scrollHeight - editorEl.clientHeight);
    const maxPvScroll = Math.max(0, preview.scrollHeight - preview.clientHeight);
    if (maxEdScroll <= 0 || maxPvScroll <= 0) {
      scrollAnchors = [{ edY: 0, pvY: 0 }, { edY: maxEdScroll, pvY: maxPvScroll }];
      return;
    }

    const rawText = editorCtrl ? editorCtrl.getValue() : (editorEl.value || '');
    const lines = rawText.split('\n');
    const totalLines = lines.length;
    const blockEls = Array.from(preview.querySelectorAll('[data-source-line]'));
    const anchorItems = [];
    let lastLine = 0;
    for (const el of blockEls) {
      const lineNum = Number(el.dataset.sourceLine || 0);
      if (lineNum > lastLine && lineNum >= 1 && lineNum <= totalLines) {
        lastLine = lineNum;
        anchorItems.push({
          line: lineNum,
          pvY: el.getBoundingClientRect().top - previewRect.top + pvScrollTop,
        });
      }
    }

    if (anchorItems.length === 0) {
      scrollAnchors = [{ edY: 0, pvY: 0 }, { edY: maxEdScroll, pvY: maxPvScroll }];
      return;
    }

    const anchors = [{ edY: 0, pvY: 0 }];
    const useCmMetrics = editorCtrl && editorCtrl.getLineOffsetTop(1) !== null;
    if (useCmMetrics) {
      for (const item of anchorItems) {
        const lineTop = editorCtrl.getLineOffsetTop(item.line);
        if (lineTop === null) continue;
        const edY = Math.max(0, Math.min(maxEdScroll, lineTop));
        const pvY = Math.max(0, Math.min(maxPvScroll, item.pvY));
        const prev = anchors[anchors.length - 1];
        if (edY > prev.edY && pvY > prev.pvY) {
          anchors.push({ edY, pvY });
        }
      }
    } else {
      // Measure soft-wrapped textarea offsets in a single offscreen batch
      const mirror = ensureEditorMirror();
      const cs = getComputedStyle(editorEl);
      mirror.style.fontFamily = cs.fontFamily;
      mirror.style.fontSize = cs.fontSize;
      mirror.style.lineHeight = cs.lineHeight;
      mirror.style.letterSpacing = cs.letterSpacing;
      mirror.style.tabSize = cs.tabSize || '2';
      mirror.style.paddingTop = cs.paddingTop;
      mirror.style.paddingBottom = cs.paddingBottom;
      mirror.style.paddingLeft = cs.paddingLeft;
      mirror.style.paddingRight = cs.paddingRight;
      mirror.style.width = `${editorEl.clientWidth}px`;

      mirror.textContent = '';
      const frag = document.createDocumentFragment();
      const chunkEls = [];
      let cursorLine = 1;
      for (const item of anchorItems) {
        const chunkDiv = document.createElement('div');
        if (item.line > cursorLine) {
          const slice = lines.slice(cursorLine - 1, item.line - 1);
          chunkDiv.textContent = slice.map((l) => (l === '' ? '\u200b' : l)).join('\n');
        }
        frag.appendChild(chunkDiv);
        chunkEls.push({ div: chunkDiv, pvY: item.pvY });
        cursorLine = item.line;
      }
      if (cursorLine <= totalLines) {
        const tailDiv = document.createElement('div');
        const slice = lines.slice(cursorLine - 1);
        tailDiv.textContent = slice.map((l) => (l === '' ? '\u200b' : l)).join('\n');
        frag.appendChild(tailDiv);
      }
      mirror.appendChild(frag);

      const padTop = parseFloat(cs.paddingTop) || 0;
      for (const entry of chunkEls) {
        const edY = Math.max(0, Math.min(maxEdScroll, entry.div.offsetTop - padTop));
        const pvY = Math.max(0, Math.min(maxPvScroll, entry.pvY));
        const prev = anchors[anchors.length - 1];
        if (edY > prev.edY && pvY > prev.pvY) {
          anchors.push({ edY, pvY });
        }
      }
    }

    const tail = anchors[anchors.length - 1];
    if (maxEdScroll > tail.edY && maxPvScroll > tail.pvY) {
      anchors.push({ edY: maxEdScroll, pvY: maxPvScroll });
    } else if (anchors.length > 1) {
      tail.edY = maxEdScroll;
      tail.pvY = maxPvScroll;
    } else {
      anchors.push({ edY: maxEdScroll, pvY: maxPvScroll });
    }
    scrollAnchors = anchors;
  }

  function interpolateScroll(anchors, value, fromKey, toKey, fallbackMaxFrom, fallbackMaxTo) {
    if (value <= 0) return 0;
    if (!anchors || anchors.length < 2) {
      if (fallbackMaxFrom <= 0) return 0;
      return Math.max(0, Math.min(fallbackMaxTo, (value / fallbackMaxFrom) * fallbackMaxTo));
    }
    const last = anchors[anchors.length - 1];
    if (value >= last[fromKey]) return last[toKey];

    let lo = 0;
    let hi = anchors.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (anchors[mid][fromKey] <= value) lo = mid;
      else hi = mid;
    }
    const a = anchors[lo];
    const b = anchors[hi];
    const span = b[fromKey] - a[fromKey];
    if (span <= 0) return a[toKey];
    const frac = Math.max(0, Math.min(1, (value - a[fromKey]) / span));
    return a[toKey] + (b[toKey] - a[toKey]) * frac;
  }

  function updateTocScrollSpy() {
    const preview = $('preview');
    const tocList = $('toc-list');
    if (!preview || !tocList || cachedHeadingOffsets.length === 0) return;

    const threshold = preview.scrollTop + 48;
    let activeId = cachedHeadingOffsets[0].id;
    for (const h of cachedHeadingOffsets) {
      if (h.top <= threshold) {
        activeId = h.id;
      } else {
        break;
      }
    }
    tocList.querySelectorAll('a').forEach((a) => {
      a.classList.toggle('is-active', a.dataset.headingId === activeId);
    });
  }

  // --- Driver-locked, rAF-coalesced bidirectional scroll sync ---
  function onEditorScroll() {
    if (!state.syncScroll || activeScrollDriver === 'preview') return;
    if (performance.now() < ignoreEditorScrollUntil) return;
    if (editorRafPending) return;

    editorRafPending = true;
    requestAnimationFrame(() => {
      editorRafPending = false;
      if (!state.syncScroll || activeScrollDriver === 'preview') return;
      if (performance.now() < ignoreEditorScrollUntil) return;

      const editorEl = editorCtrl ? editorCtrl.getScrollElement() : $('editor');
      const preview = $('preview');
      if (!editorEl || !preview) return;

      const maxEd = Math.max(0, editorEl.scrollHeight - editorEl.clientHeight);
      const maxPv = Math.max(0, preview.scrollHeight - preview.clientHeight);
      const targetPv = Math.round(
        interpolateScroll(scrollAnchors, editorEl.scrollTop, 'edY', 'pvY', maxEd, maxPv)
      );
      if (Math.abs(preview.scrollTop - targetPv) >= 1) {
        ignorePreviewScrollUntil = performance.now() + 180;
        preview.scrollTop = targetPv;
      }
    });
  }

  function onPreviewScroll() {
    if (previewRafPending) return;

    previewRafPending = true;
    requestAnimationFrame(() => {
      previewRafPending = false;
      updateTocScrollSpy();

      if (!state.syncScroll || activeScrollDriver === 'editor') return;
      if (performance.now() < ignorePreviewScrollUntil) return;

      const editorEl = editorCtrl ? editorCtrl.getScrollElement() : $('editor');
      const preview = $('preview');
      if (!editorEl || !preview) return;

      const maxEd = Math.max(0, editorEl.scrollHeight - editorEl.clientHeight);
      const maxPv = Math.max(0, preview.scrollHeight - preview.clientHeight);
      const targetEd = Math.round(
        interpolateScroll(scrollAnchors, preview.scrollTop, 'pvY', 'edY', maxPv, maxEd)
      );
      if (Math.abs(editorEl.scrollTop - targetEd) >= 1) {
        ignoreEditorScrollUntil = performance.now() + 180;
        editorEl.scrollTop = targetEd;
      }
    });
  }

  // --- Task list checkbox two-way toggle ---
  function toggleTaskInMarkdown(taskIndex, checked) {
    if (!editorCtrl) return;
    const text = editorCtrl.getValue();
    const lines = text.split('\n');
    let inFence = false;
    let fenceChar = '';
    let seen = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
      if (fenceMatch) {
        const ch = fenceMatch[1][0];
        if (!inFence) {
          inFence = true;
          fenceChar = ch;
        } else if (ch === fenceChar) {
          inFence = false;
        }
        continue;
      }
      if (inFence) continue;
      const taskMatch = line.match(/^(\s*(?:[-*+]|\d+\.)\s+\[)([ xX])(\]\s*.*)$/);
      if (taskMatch) {
        if (seen === taskIndex) {
          lines[i] = `${taskMatch[1]}${checked ? 'x' : ' '}${taskMatch[3]}`;
          const updated = lines.join('\n');
          editorCtrl.setValue(updated);
          setDirty(true);
          scheduleAutosave();
          if (!state.serverMode) {
            try { localStorage.setItem(LS_KEYS.draft, updated); } catch (_) {}
          }
          updatePreviewNow();
          return;
        }
        seen++;
      }
    }
  }

  // --- Workspace & File operations (Server Mode) ---
  async function refreshTree() {
    if (!state.serverMode) return;
    try {
      const data = await global.MdApi.getTree(false);
      state.tree = data.tree || [];
      state.workspaceRoot = data.root || state.workspaceRoot;
      syncWorkspaceInputs();
      renderFileTree();
    } catch (err) {
      showToast(`Failed to refresh files: ${err.message}`, 'error');
    }
  }

  function findFirstMarkdownPath(nodes) {
    const preferred = ['outline.md', 'README.md', 'readme.md', 'AGENTS.md'];
    for (const p of preferred) {
      if (nodes.some((n) => n.type === 'file' && n.path === p)) return p;
    }
    for (const n of nodes) {
      if (n.type === 'file') return n.path;
    }
    for (const n of nodes) {
      if (n.type === 'dir' && n.children) {
        const nested = findFirstMarkdownPath(n.children);
        if (nested) return nested;
      }
    }
    return null;
  }

  function flattenFiles(nodes, out = []) {
    for (const n of nodes) {
      if (n.type === 'file') out.push(n);
      else if (n.type === 'dir' && n.children) flattenFiles(n.children, out);
    }
    return out;
  }

  function renderFileTree() {
    const container = $('file-tree');
    if (!container) return;

    if (!state.serverMode) {
      container.innerHTML =
        '<div class="sidebar-notice">' +
        '<p><strong>Offline Mode</strong></p>' +
        '<p>No local file server detected. Run <code>Folio.exe</code> or <code>python server.py</code> to browse workspace folders, save with <code>Ctrl+S</code>, paste images, and search files.</p>' +
        '<p>Drag-and-drop <code>.md</code> files, inline <code>Ctrl+V</code> image paste, and exports remain available.</p>' +
        '</div>';
      return;
    }

    container.innerHTML = '';
    if (!state.tree || state.tree.length === 0) {
      container.innerHTML = '<div class="toc-empty">No Markdown files in workspace</div>';
      return;
    }

    const ul = document.createElement('ul');
    ul.className = 'tree-list';
    buildTreeDom(state.tree, ul, 0);
    container.appendChild(ul);
  }

  function buildTreeDom(nodes, parentEl, depth) {
    nodes.forEach((node) => {
      const li = document.createElement('li');
      li.className = 'tree-item';

      const row = document.createElement('div');
      row.className = `tree-row ${node.type === 'file' && node.path === state.currentPath ? 'is-active' : ''}`;
      row.style.paddingLeft = `${10 + depth * 14}px`;

      const isCollapsed = state.collapsedDirs.has(node.path);
      const label = document.createElement('span');
      label.className = 'tree-label';
      label.textContent = node.type === 'dir' ? `${isCollapsed ? '▸' : '▾'} ${node.name}` : node.name;
      label.title = node.path;
      row.appendChild(label);

      const actions = document.createElement('span');
      actions.className = 'tree-actions';

      const btnRen = document.createElement('button');
      btnRen.type = 'button';
      btnRen.className = 'tree-action-btn';
      btnRen.textContent = 'Rename';
      btnRen.addEventListener('click', (e) => {
        e.stopPropagation();
        promptRenameEntry(node);
      });
      actions.appendChild(btnRen);

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'tree-action-btn tree-action-danger';
      btnDel.textContent = 'Delete';
      btnDel.addEventListener('click', (e) => {
        e.stopPropagation();
        promptDeleteEntry(node);
      });
      actions.appendChild(btnDel);

      row.appendChild(actions);

      row.addEventListener('click', () => {
        if (node.type === 'dir') {
          if (state.collapsedDirs.has(node.path)) {
            state.collapsedDirs.delete(node.path);
          } else {
            state.collapsedDirs.add(node.path);
          }
          renderFileTree();
        } else {
          openWorkspaceFile(node.path);
        }
      });

      li.appendChild(row);
      if (node.type === 'dir' && node.children && node.children.length > 0 && !isCollapsed) {
        const subUl = document.createElement('ul');
        subUl.className = 'tree-list';
        buildTreeDom(node.children, subUl, depth + 1);
        li.appendChild(subUl);
      }
      parentEl.appendChild(li);
    });
  }

  async function openWorkspaceFile(relPath, skipDirtyPrompt = false) {
    if (!state.serverMode || !relPath) return;
    if (state.dirty && !skipDirtyPrompt && relPath !== state.currentPath) {
      const ok = window.confirm(`"${state.currentName}" has unsaved changes. Discard them and open ${relPath}?`);
      if (!ok) return;
    }

    try {
      const doc = await global.MdApi.readFile(relPath);
      state.currentPath = doc.path;
      state.currentName = doc.name;
      state.diskMtime = doc.mtime;
      hideDiskChangeBanner();
      editorCtrl.setValue(doc.content);
      setDirty(false);
      updatePreviewNow();
      renderFileTree();
      try { localStorage.setItem(LS_KEYS.lastFile, doc.path); } catch (_) {}
    } catch (err) {
      showToast(`Open failed: ${err.message}`, 'error');
    }
  }

  async function saveCurrentFile(force = false) {
    if (!editorCtrl) return;
    const content = editorCtrl.getValue();

    if (!state.serverMode || !state.currentPath) {
      try { localStorage.setItem(LS_KEYS.draft, content); } catch (_) {}
      setDirty(false);
      showToast(state.serverMode ? 'Select or create a workspace file first (cached draft locally)' : 'Saved draft to browser storage', 'info');
      return;
    }

    try {
      const res = await global.MdApi.saveFile(state.currentPath, content, state.diskMtime, force);
      state.diskMtime = res.mtime;
      setDirty(false);
      hideDiskChangeBanner();
      showToast(`Saved ${state.currentPath}`, 'success');
    } catch (err) {
      if (err.status === 409) {
        showDiskChangeBanner('File modified on disk externally. Choose Overwrite or Reload.');
        showToast('Save conflict: file modified externally', 'error', 4000);
      } else {
        showToast(`Save failed: ${err.message}`, 'error');
      }
    }
  }

  function scheduleAutosave() {
    if (!state.autosave || !state.serverMode || !state.currentPath) return;
    clearTimeout(autosaveTimer);
    const delay = state.settings?.autosaveDelay || 1500;
    autosaveTimer = setTimeout(() => {
      if (state.dirty) saveCurrentFile(false);
    }, delay);
  }

  function showDiskChangeBanner(msg) {
    const banner = $('disk-change-banner');
    const txt = $('disk-change-msg');
    if (txt && msg) txt.textContent = msg;
    if (banner) banner.hidden = false;
  }

  function hideDiskChangeBanner() {
    const banner = $('disk-change-banner');
    if (banner) banner.hidden = true;
  }

  function startStatPolling() {
    if (statPollTimer) clearInterval(statPollTimer);
    statPollTimer = setInterval(async () => {
      if (!state.serverMode || !state.currentPath || state.diskMtime === null) return;
      try {
        const st = await global.MdApi.statFile(state.currentPath);
        if (st.exists && Math.abs(st.mtime - state.diskMtime) > 0.05) {
          if (!state.dirty && state.settings.autoReloadExternal) {
            await openWorkspaceFile(state.currentPath, true);
            showToast(`Reloaded external changes: ${state.currentName}`, 'info');
          } else {
            showDiskChangeBanner(
              state.dirty
                ? 'External disk change detected with unsaved editor edits'
                : 'External disk change detected'
            );
          }
        }
      } catch (_) {
        // ignore transient polling failure
      }
    }, 3000);
  }

  async function promptCreateEntry(type) {
    if (!state.serverMode) {
      showToast('Creating disk files requires desktop mode or server.py', 'error');
      return;
    }
    const label = type === 'dir' ? 'New folder path (relative to workspace):' : 'New Markdown file path (e.g. notes/demo.md):';
    const defVal = type === 'dir' ? 'notes' : `note-${new Date().toISOString().slice(0, 10)}.md`;
    const rel = window.prompt(label, defVal);
    if (!rel || !rel.trim()) return;
    try {
      const cleaned = rel.trim();
      const initContent = type === 'file' ? `# ${cleaned.split('/').pop().replace(/\.[^.]+$/, '')}\n\n` : '';
      const created = await global.MdApi.createEntry(cleaned, type, initContent);
      await refreshTree();
      if (type === 'file') {
        await openWorkspaceFile(created.path, true);
      }
      showToast(`Created ${created.path}`, 'success');
    } catch (err) {
      showToast(`Create failed: ${err.message}`, 'error');
    }
  }

  async function promptRenameEntry(node) {
    const nextPath = window.prompt(`Rename "${node.path}" to:`, node.path);
    if (!nextPath || nextPath.trim() === node.path) return;
    try {
      const res = await global.MdApi.renameEntry(node.path, nextPath.trim());
      if (state.currentPath === node.path) {
        state.currentPath = res.new_path;
        state.currentName = res.new_path.split('/').pop();
        setDirty(state.dirty);
      }
      await refreshTree();
      showToast(`Renamed to ${res.new_path}`, 'success');
    } catch (err) {
      showToast(`Rename failed: ${err.message}`, 'error');
    }
  }

  async function promptDeleteEntry(node) {
    const ok = window.confirm(`Delete "${node.path}"?${node.type === 'dir' ? ' (Only empty folders can be deleted)' : ''}`);
    if (!ok) return;
    try {
      await global.MdApi.deleteEntry(node.path);
      if (state.currentPath === node.path) {
        state.currentPath = null;
        state.diskMtime = null;
        setDirty(false);
      }
      await refreshTree();
      showToast(`Deleted ${node.path}`, 'info');
    } catch (err) {
      showToast(`Delete failed: ${err.message}`, 'error');
    }
  }

  async function runWorkspaceSearch(query) {
    const box = $('search-results');
    if (!box) return;
    if (!state.serverMode) {
      box.innerHTML = '<div class="toc-empty">Workspace search requires desktop mode or server.py</div>';
      return;
    }
    const q = query.trim();
    if (!q) {
      box.innerHTML = '<div class="toc-empty">Type keywords to search Markdown files</div>';
      return;
    }
    try {
      const data = await global.MdApi.searchWorkspace(q, 60);
      const results = data.results || [];
      box.innerHTML = '';
      if (results.length === 0) {
        box.innerHTML = '<div class="toc-empty">No matches found</div>';
        return;
      }
      results.forEach((item) => {
        const div = document.createElement('div');
        div.className = 'search-result-item';
        div.innerHTML =
          `<div class="search-result-meta"><span class="sr-file">${escapeText(item.path)}</span><span class="sr-line">L${item.line}</span></div>` +
          `<div class="search-result-snippet">${escapeText(item.snippet)}</div>`;
        div.addEventListener('click', async () => {
          if (state.currentPath !== item.path) {
            await openWorkspaceFile(item.path);
          }
          if (state.viewMode === 'preview') setViewMode('split');
          activeScrollDriver = 'editor';
          editorCtrl.scrollToLine(item.line, true);
        });
        box.appendChild(div);
      });
    } catch (err) {
      box.innerHTML = `<div class="toc-empty">Search failed: ${escapeText(err.message)}</div>`;
    }
  }

  // --- Image Paste ---
  function handleImagePaste(file) {
    const reader = new FileReader();
    reader.onload = async (ev) => {
      const dataUrl = String(ev.target?.result || '');
      if (!dataUrl) return;
      if (state.serverMode) {
        try {
          const uploaded = await global.MdApi.uploadAsset(
            state.currentPath || '',
            file.name || 'paste.png',
            dataUrl
          );
          editorCtrl.insertText(`![image](${uploaded.rel_url})\n`);
          showToast(`Saved image to ${uploaded.workspace_path}`, 'success');
          return;
        } catch (err) {
          showToast(`Image upload failed, embedded inline: ${err.message}`, 'error');
        }
      }
      editorCtrl.insertText(`![image](${dataUrl})\n`);
      showToast('Inserted clipboard image inline', 'info');
    };
    reader.readAsDataURL(file);
  }

  // --- Claude Code-style Slash Command Registry & Palette ---
  function parseToggleArg(arg, currentVal) {
    const a = String(arg || '').trim().toLowerCase();
    if (!a) return !currentVal;
    if (['on', '1', 'true', 'yes', 'enable', 'open'].includes(a)) return true;
    if (['off', '0', 'false', 'no', 'disable', 'close'].includes(a)) return false;
    return !currentVal;
  }

  async function switchWorkspaceByPath(targetPath) {
    const cleaned = String(targetPath || '').trim();
    if (!cleaned) {
      openSettings('general');
      setTimeout(() => $('settings-workspace-input')?.focus(), 30);
      return;
    }
    if (!state.serverMode) {
      showToast('Switching workspace requires desktop mode or server.py', 'error');
      return;
    }
    try {
      const res = await global.MdApi.switchWorkspace(cleaned);
      state.workspaceRoot = res.root;
      state.currentPath = null;
      state.diskMtime = null;
      await refreshTree();
      showToast(`Workspace switched to ${res.root}`, 'success');
    } catch (err) {
      showToast(`Switch failed: ${err.message}`, 'error');
    }
  }

  function updateSetting(key, value) {
    state.settings[key] = value;
    applySettings();
    saveSettings();
  }

  function getSlashCommands() {
    return [
      {
        name: 'theme',
        aliases: ['t'],
        argsHint: '<preset>',
        group: 'Appearance',
        description: 'Switch global color theme',
        needsArg: true,
        argOptions: THEME_META,
        run(arg) {
          const target = String(arg || '').trim().toLowerCase();
          if (!target) {
            openSettings('themes');
            return;
          }
          const matched = THEME_META.find((t) => t.id === target || t.label.toLowerCase().includes(target));
          if (!matched) {
            showToast(`Theme not found: "${arg}"`, 'error');
            return;
          }
          global.MdThemes.setGlobalTheme(matched.id);
          showToast(`Theme switched to ${matched.label}`, 'success', 1800);
        },
      },
      {
        name: 'view',
        aliases: ['mode'],
        argsHint: '<split|preview|editor>',
        group: 'View',
        description: 'Switch workspace view mode',
        needsArg: true,
        argOptions: [
          { id: 'split', label: 'Split View (Split)' },
          { id: 'preview', label: 'Reading Mode (Read)' },
          { id: 'editor', label: 'Source Mode (Write)' },
        ],
        run(arg) {
          const v = String(arg || '').trim().toLowerCase();
          if (['split', 'preview', 'editor'].includes(v)) {
            setViewMode(v);
          } else {
            showToast(`Invalid view "${arg}". Use split, preview, or editor`, 'error');
          }
        },
      },
      {
        name: 'split',
        aliases: [],
        argsHint: '',
        group: 'View',
        description: 'Switch to Split view',
        run: () => setViewMode('split'),
      },
      {
        name: 'read',
        aliases: ['preview'],
        argsHint: '',
        group: 'View',
        description: 'Switch to Reading view',
        run: () => setViewMode('preview'),
      },
      {
        name: 'write',
        aliases: ['editor', 'source'],
        argsHint: '',
        group: 'View',
        description: 'Switch to Source view',
        run: () => setViewMode('editor'),
      },
      {
        name: 'prefs',
        aliases: ['settings', 'config', 'pref'],
        argsHint: '[tab]',
        group: 'Prefs',
        description: 'Open Folio Preferences modal',
        needsArg: false,
        argOptions: Object.entries(SETTINGS_TABS).map(([id, label]) => ({ id, label })),
        run(arg) {
          const tab = String(arg || '').trim().toLowerCase();
          openSettings(SETTINGS_TABS[tab] ? tab : 'general');
        },
      },
      {
        name: 'export',
        aliases: [],
        argsHint: '<html|md|pdf>',
        group: 'Export',
        description: 'Export document as HTML, Markdown, or PDF',
        needsArg: true,
        argOptions: [
          { id: 'html', label: 'Export standalone HTML document' },
          { id: 'md', label: 'Download .md source file' },
          { id: 'pdf', label: 'Print / Export PDF' },
        ],
        run(arg) {
          const fmt = String(arg || '').trim().toLowerCase();
          if (fmt === 'html') exportHtml();
          else if (fmt === 'md' || fmt === 'markdown') exportMarkdown();
          else if (fmt === 'pdf' || fmt === 'print') window.print();
          else showToast(`Unsupported export format "${arg}"`, 'error');
        },
      },
      {
        name: 'print',
        aliases: ['pdf'],
        argsHint: '',
        group: 'Export',
        description: 'Print or export to PDF',
        run: () => window.print(),
      },
      {
        name: 'save',
        aliases: ['w'],
        argsHint: '',
        group: 'File',
        description: 'Save current document (Ctrl+S)',
        run: () => saveCurrentFile(false),
      },
      {
        name: 'new',
        aliases: ['touch'],
        argsHint: '[path]',
        group: 'File',
        description: 'Create a new Markdown file',
        async run(arg) {
          const cleaned = String(arg || '').trim();
          if (!cleaned) {
            await promptCreateEntry('file');
            return;
          }
          if (!state.serverMode) {
            showToast('Creating disk files requires desktop mode or server.py', 'error');
            return;
          }
          try {
            const title = cleaned.split('/').pop().replace(/\.[^.]+$/, '');
            const created = await global.MdApi.createEntry(cleaned, 'file', `# ${title}\n\n`);
            await refreshTree();
            await openWorkspaceFile(created.path, true);
            showToast(`Created ${created.path}`, 'success');
          } catch (err) {
            showToast(`Create failed: ${err.message}`, 'error');
          }
        },
      },
      {
        name: 'open',
        aliases: [],
        argsHint: '',
        group: 'File',
        description: 'Open a local .md file from disk',
        run: () => $('file-input')?.click(),
      },
      {
        name: 'sample',
        aliases: ['demo'],
        argsHint: '',
        group: 'File',
        description: 'Load built-in Folio Workspace Guide',
        run: loadSampleDraft,
      },
      {
        name: 'workspace',
        aliases: ['cd', 'ws'],
        argsHint: '[path]',
        group: 'Workspace',
        description: 'Switch workspace root folder',
        run: (arg) => switchWorkspaceByPath(arg),
      },
      {
        name: 'search',
        aliases: ['grep'],
        argsHint: '[query]',
        group: 'Workspace',
        description: 'Search full text across workspace files',
        run(arg) {
          if (state.sidebarCollapsed) {
            state.sidebarCollapsed = false;
            applyLayoutVars();
          }
          setSidebarTab('search');
          const input = $('search-input');
          if (arg && input) {
            input.value = arg;
            runWorkspaceSearch(arg);
          }
        },
      },
      {
        name: 'find',
        aliases: [],
        argsHint: '[text]',
        group: 'Edit',
        description: 'Find or replace in the current document',
        run(arg) {
          if (state.viewMode === 'preview') setViewMode('split');
          if (editorCtrl) {
            editorCtrl.openFind(false);
            const fi = $('find-input');
            if (arg && fi) {
              fi.value = arg;
              fi.dispatchEvent(new Event('input'));
            }
          }
        },
      },
      {
        name: 'sync',
        aliases: [],
        argsHint: '[on|off]',
        group: 'Mode',
        description: 'Toggle line-level bidirectional scroll sync',
        argOptions: [
          { id: 'on', label: 'Enable scroll sync' },
          { id: 'off', label: 'Disable scroll sync' },
        ],
        run: (arg) => toggleSyncScroll(parseToggleArg(arg, state.syncScroll)),
      },
      {
        name: 'autosave',
        aliases: [],
        argsHint: '[on|off]',
        group: 'Mode',
        description: 'Toggle automatic disk saving',
        argOptions: [
          { id: 'on', label: 'Enable Autosave' },
          { id: 'off', label: 'Disable Autosave' },
        ],
        run: (arg) => toggleAutosave(parseToggleArg(arg, state.autosave)),
      },
      {
        name: 'typewriter',
        aliases: ['tw'],
        argsHint: '[on|off]',
        group: 'Mode',
        description: 'Toggle Typewriter centered scrolling',
        argOptions: [
          { id: 'on', label: 'Enable Typewriter scrolling' },
          { id: 'off', label: 'Disable Typewriter scrolling' },
        ],
        run: (arg) => toggleTypewriter(parseToggleArg(arg, state.settings.typewriter)),
      },
      {
        name: 'zen',
        aliases: ['focus'],
        argsHint: '[on|off]',
        group: 'Mode',
        description: 'Toggle distraction-free Zen mode',
        argOptions: [
          { id: 'on', label: 'Enter Zen mode' },
          { id: 'off', label: 'Exit Zen mode' },
        ],
        run: (arg) => toggleFocusMode(parseToggleArg(arg, state.focusMode)),
      },
      {
        name: 'sidebar',
        aliases: [],
        argsHint: '[on|off]',
        group: 'View',
        description: 'Expand or collapse the left sidebar',
        argOptions: [
          { id: 'on', label: 'Show sidebar' },
          { id: 'off', label: 'Collapse sidebar' },
        ],
        run(arg) {
          const wantVisible = arg ? parseToggleArg(arg, !state.sidebarCollapsed) : state.sidebarCollapsed;
          state.sidebarCollapsed = !wantVisible;
          applyLayoutVars();
          scheduleAnchorRebuild();
        },
      },
      {
        name: 'formatbar',
        aliases: ['toolbar'],
        argsHint: '[on|off]',
        group: 'Edit',
        description: 'Show or hide formatting toolbar',
        argOptions: [
          { id: 'on', label: 'Show format bar' },
          { id: 'off', label: 'Hide format bar' },
        ],
        run(arg) {
          const next = parseToggleArg(arg, state.settings.showFormatBar);
          updateSetting('showFormatBar', next);
          showToast(next ? 'Format bar shown' : 'Format bar hidden', 'info', 1600);
        },
      },
      {
        name: 'live',
        aliases: ['wysiwyg', 'rich'],
        argsHint: '[on|off]',
        group: 'Mode',
        description: 'Toggle Live Preview WYSIWYG editing (CM6)',
        argOptions: [
          { id: 'on', label: 'Enable Live Preview' },
          { id: 'off', label: 'Switch to Raw Source' },
        ],
        run: (arg) => toggleLivePreview(parseToggleArg(arg, state.settings.livePreview)),
      },
      {
        name: 'slip',
        aliases: ['nano', 'shorthand', 'quick', 'note'],
        argsHint: '',
        group: 'View',
        description: 'Open floating Folio Slip quick-note window',
        run: () => global.MdApi.openNanoWindow(null),
      },
      {
        name: 'hibernate',
        aliases: ['tray', 'sleep'],
        argsHint: '',
        group: 'Mode',
        description: 'Destroy windows and hibernate to system tray (Desktop)',
        run() {
          if (!state.desktopMode) {
            showToast('System tray hibernation is available in Desktop mode (Folio.exe)', 'info');
            return;
          }
          global.MdApi.hibernateWindow();
        },
      },
      {
        name: 'reset',
        aliases: [],
        argsHint: '',
        group: 'Prefs',
        description: 'Reset theme and typography presets to defaults',
        run() {
          global.MdThemes.resetAll();
          showToast('Reset themes & typography to defaults', 'info');
        },
      },
      {
        name: 'help',
        aliases: ['?'],
        argsHint: '',
        group: 'Prefs',
        description: 'View all slash commands & keyboard shortcuts',
        run: () => openSettings('shortcuts'),
      },
    ];
  }

  function findSlashCommand(cmdToken) {
    const token = String(cmdToken || '').trim().toLowerCase();
    if (!token) return null;
    const cmds = getSlashCommands();
    return cmds.find((c) => c.name === token || (c.aliases && c.aliases.includes(token))) || null;
  }

  function runSlashCommand(rawCommandText) {
    const text = String(rawCommandText || '').trim();
    const body = text.startsWith('/') ? text.slice(1).trim() : text;
    if (!body) return false;
    const spaceIdx = body.search(/\s/);
    const cmdName = (spaceIdx === -1 ? body : body.slice(0, spaceIdx)).toLowerCase();
    const arg = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1).trim();
    const cmd = findSlashCommand(cmdName);
    if (!cmd) {
      showToast(`Unknown command /${cmdName}. Run /help to list commands.`, 'error');
      return false;
    }
    cmd.run(arg);
    return true;
  }

  function openCommandPalette(initialText = '') {
    const modal = $('command-palette');
    const input = $('palette-input');
    if (!modal || !input) return;
    modal.hidden = false;
    input.value = String(initialText || '');
    renderPaletteList(input.value);
    input.focus();
    const len = input.value.length;
    input.setSelectionRange(len, len);
  }

  function closeCommandPalette() {
    const modal = $('command-palette');
    if (modal) modal.hidden = true;
  }

  function setPaletteInputAndRender(val) {
    const input = $('palette-input');
    if (!input) return;
    input.value = val;
    renderPaletteList(val);
    input.focus();
    const len = val.length;
    input.setSelectionRange(len, len);
  }

  function renderPaletteList(rawQuery) {
    const listEl = $('palette-list');
    const modeBadge = $('palette-mode-badge');
    const hintBar = $('palette-hint-bar');
    const clearBtn = $('btn-palette-clear');
    if (!listEl) return;

    const raw = String(rawQuery || '');
    if (clearBtn) clearBtn.hidden = raw.length === 0;
    const isSlash = raw.trimStart().startsWith('/');

    if (modeBadge) {
      modeBadge.textContent = isSlash ? '/' : '⌕';
      modeBadge.classList.toggle('is-slash', isSlash);
    }

    const cmds = getSlashCommands();
    let entries = [];

    if (isSlash) {
      const afterSlash = raw.trimStart().slice(1);
      const spaceIdx = afterSlash.search(/\s/);

      if (spaceIdx === -1) {
        const q = afterSlash.toLowerCase();
        if (hintBar) {
          hintBar.textContent = q
            ? `Filtering commands: "/${q}" — Tab to complete, Enter to run`
            : 'Slash command mode — type to filter, or click to run';
        }
        const matched = cmds.filter((c) =>
          !q ||
          c.name.includes(q) ||
          (c.aliases && c.aliases.some((a) => a.includes(q))) ||
          c.description.toLowerCase().includes(q) ||
          c.group.toLowerCase().includes(q)
        );
        entries = matched.map((c) => ({
          kind: 'slash-cmd',
          group: c.group,
          cmdLabel: `/${c.name}`,
          argsHint: c.argsHint || '',
          desc: c.description,
          tabComplete() {
            setPaletteInputAndRender(`/${c.name}${c.argsHint ? ' ' : ''}`);
          },
          run() {
            if (c.needsArg) {
              setPaletteInputAndRender(`/${c.name} `);
              return;
            }
            closeCommandPalette();
            c.run('');
          },
        }));
      } else {
        const cmdToken = afterSlash.slice(0, spaceIdx).toLowerCase();
        const argRaw = afterSlash.slice(spaceIdx + 1);
        const argQuery = argRaw.trim().toLowerCase();
        const cmd = findSlashCommand(cmdToken);

        if (!cmd) {
          if (hintBar) hintBar.textContent = `Unknown command /${cmdToken}`;
          entries = [];
        } else if (cmd.argOptions && cmd.argOptions.length > 0) {
          if (hintBar) {
            hintBar.textContent = `/${cmd.name} ${cmd.argsHint || ''} — ${cmd.description}`;
          }
          const filteredOpts = cmd.argOptions.filter(
            (opt) => !argQuery || opt.id.toLowerCase().includes(argQuery) || opt.label.toLowerCase().includes(argQuery)
          );
          entries = filteredOpts.map((opt) => ({
            kind: 'slash-arg',
            group: cmd.group,
            cmdLabel: `/${cmd.name} ${opt.id}`,
            argsHint: '',
            desc: opt.label,
            tabComplete() {
              setPaletteInputAndRender(`/${cmd.name} ${opt.id}`);
            },
            run() {
              closeCommandPalette();
              cmd.run(opt.id);
            },
          }));
        } else {
          if (hintBar) {
            hintBar.textContent = `/${cmd.name} ${cmd.argsHint || ''} — Press Enter to run`;
          }
          entries = [
            {
              kind: 'slash-exec',
              group: cmd.group,
              cmdLabel: argRaw.trim() ? `/${cmd.name} ${argRaw.trim()}` : `/${cmd.name}`,
              argsHint: '',
              desc: cmd.description,
              tabComplete() {
                setPaletteInputAndRender(`/${cmd.name}${argRaw.trim() ? ' ' + argRaw.trim() : ' '}`);
              },
              run() {
                closeCommandPalette();
                cmd.run(argRaw.trim());
              },
            },
          ];
        }
      }
    } else {
      const q = raw.trim().toLowerCase();
      if (hintBar) {
        hintBar.textContent = 'Jump to workspace files & commands · Type / for slash commands';
      }
      const fileItems = state.serverMode
        ? flattenFiles(state.tree).map((f) => ({
            kind: 'file',
            group: 'Files',
            cmdLabel: f.path,
            argsHint: '',
            desc: 'Open workspace file',
            run() {
              closeCommandPalette();
              openWorkspaceFile(f.path);
            },
          }))
        : [];
      const cmdItems = cmds.map((c) => ({
        kind: 'slash-cmd',
        group: c.group,
        cmdLabel: `/${c.name}`,
        argsHint: c.argsHint || '',
        desc: c.description,
        tabComplete() {
          setPaletteInputAndRender(`/${c.name}${c.argsHint ? ' ' : ''}`);
        },
        run() {
          if (c.needsArg) {
            setPaletteInputAndRender(`/${c.name} `);
            return;
          }
          closeCommandPalette();
          c.run('');
        },
      }));
      const combined = [...fileItems, ...cmdItems];
      entries = q
        ? combined.filter(
            (it) =>
              it.cmdLabel.toLowerCase().includes(q) ||
              it.desc.toLowerCase().includes(q) ||
              it.group.toLowerCase().includes(q)
          )
        : combined;
    }

    paletteItems = entries.slice(0, 50);
    paletteSelectedIdx = 0;

    listEl.innerHTML = '';
    if (paletteItems.length === 0) {
      listEl.innerHTML = `<li class="toc-empty">${isSlash ? 'No matching slash command. Try /help' : 'No matching files or commands'}</li>`;
      return;
    }

    paletteItems.forEach((it, idx) => {
      const li = document.createElement('li');
      li.className = `palette-item ${idx === 0 ? 'is-selected' : ''}`;
      const argsHtml = it.argsHint ? `<span class="palette-args">${escapeText(it.argsHint)}</span>` : '';
      const mainClass = it.kind === 'file' ? 'palette-file' : 'palette-cmd';
      li.innerHTML =
        `<span class="palette-group">${escapeText(it.group)}</span>` +
        `<span class="${mainClass}">${escapeText(it.cmdLabel)}</span>` +
        argsHtml +
        `<span class="palette-desc">${escapeText(it.desc)}</span>`;
      li.addEventListener('click', () => {
        it.run();
      });
      listEl.appendChild(li);
    });
  }

  function updatePaletteSelection(delta) {
    if (paletteItems.length === 0) return;
    paletteSelectedIdx = (paletteSelectedIdx + delta + paletteItems.length) % paletteItems.length;
    const items = $('palette-list')?.querySelectorAll('.palette-item') || [];
    items.forEach((el, idx) => {
      el.classList.toggle('is-selected', idx === paletteSelectedIdx);
      if (idx === paletteSelectedIdx) el.scrollIntoView({ block: 'nearest' });
    });
  }

  // --- Full GUI Settings Modal ---
  function renderSettingsCommandList(filterText = '') {
    const container = $('settings-cmd-list');
    if (!container) return;
    const q = String(filterText || '').trim().toLowerCase();
    const cmds = getSlashCommands().filter(
      (c) =>
        !q ||
        c.name.includes(q) ||
        c.description.toLowerCase().includes(q) ||
        c.group.toLowerCase().includes(q) ||
        (c.aliases && c.aliases.some((a) => a.includes(q)))
    );

    container.innerHTML = '';
    if (cmds.length === 0) {
      container.innerHTML = '<div class="toc-empty">No matching slash commands</div>';
      return;
    }

    cmds.forEach((c) => {
      const row = document.createElement('div');
      row.className = 'cmd-ref-row';
      const argsHtml = c.argsHint ? ` <span class="palette-args">${escapeText(c.argsHint)}</span>` : '';
      row.innerHTML =
        `<div class="cmd-ref-main">` +
        `<code class="cmd-ref-name">/${escapeText(c.name)}</code>${argsHtml}` +
        `<span class="cmd-ref-desc">${escapeText(c.description)}</span>` +
        `</div>`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini-btn';
      btn.textContent = 'Run';
      btn.addEventListener('click', () => {
        closeSettings();
        if (c.needsArg) {
          openCommandPalette(`/${c.name} `);
        } else {
          c.run('');
        }
      });
      row.appendChild(btn);
      container.appendChild(row);
    });
  }

  function setSettingsTab(tab) {
    const targetTab = SETTINGS_TABS[tab] ? tab : 'general';
    state.settingsTab = targetTab;
    document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.settingsTab === targetTab);
    });
    Object.keys(SETTINGS_TABS).forEach((name) => {
      const pane = $(`settings-pane-${name}`);
      if (pane) pane.hidden = name !== targetTab;
    });
    const titleEl = $('settings-pane-title');
    if (titleEl) titleEl.textContent = SETTINGS_TABS[targetTab];

    if (targetTab === 'shortcuts') {
      renderSettingsCommandList($('settings-cmd-filter')?.value || '');
    }
  }

  function openSettings(tab = state.settingsTab || 'general') {
    const modal = $('settings-modal');
    if (!modal) return;
    syncSettingsUi();
    syncWorkspaceInputs();
    modal.hidden = false;
    setSettingsTab(tab);
  }

  function closeSettings() {
    const modal = $('settings-modal');
    if (modal) modal.hidden = true;
  }

  function loadSampleDraft() {
    if (state.dirty && !window.confirm('You have unsaved edits. Replace them with the workspace guide?')) return;
    state.currentPath = null;
    state.currentName = 'Workspace Guide.md';
    state.diskMtime = null;
    editorCtrl.setValue(DEFAULT_DRAFT);
    setDirty(false);
    updatePreviewNow();
    showToast('Loaded Folio Workspace Guide', 'info', 1800);
  }

  // --- View & Mode Toggles ---
  function setViewMode(mode) {
    if (!['split', 'preview', 'editor'].includes(mode)) return;
    state.viewMode = mode;
    applyLayoutVars();
    saveLayoutPrefs();
    if (mode === 'split') {
      scheduleAnchorRebuild();
    }
  }

  function setSidebarTab(tab) {
    state.sidebarTab = tab;
    document.querySelectorAll('[data-sidebar-tab]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.sidebarTab === tab);
    });
    ['files', 'outline', 'search'].forEach((name) => {
      const pane = $(`tab-pane-${name}`);
      if (pane) pane.hidden = name !== tab;
    });
    if (tab === 'search') {
      $('search-input')?.focus();
    }
  }

  function toggleSidebar() {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    applyLayoutVars();
    scheduleAnchorRebuild();
  }

  function toggleSyncScroll(forceVal) {
    const next = typeof forceVal === 'boolean' ? forceVal : !state.syncScroll;
    updateSetting('syncScroll', next);
    showToast(next ? 'Scroll sync enabled' : 'Scroll sync disabled', 'info', 1600);
  }

  function toggleAutosave(forceVal) {
    const next = typeof forceVal === 'boolean' ? forceVal : !state.autosave;
    updateSetting('autosave', next);
    showToast(next ? 'Autosave enabled' : 'Autosave disabled', 'info', 1600);
  }

  function toggleFocusMode(forceVal) {
    const next = typeof forceVal === 'boolean' ? forceVal : !state.focusMode;
    const prev = state.focusMode;
    if (next && !prev) {
      state.preZenSidebarCollapsed = state.sidebarCollapsed;
      if (!state.sidebarCollapsed) {
        state.sidebarCollapsed = true;
        applyLayoutVars();
      }
    } else if (!next && prev) {
      if (typeof state.preZenSidebarCollapsed === 'boolean') {
        state.sidebarCollapsed = state.preZenSidebarCollapsed;
        state.preZenSidebarCollapsed = null;
        applyLayoutVars();
      }
    }
    updateSetting('focusMode', next);
    showToast(next ? 'Entered Zen mode' : 'Exited Zen mode', 'info', 1600);
  }

  function toggleLivePreview(forceVal) {
    const next = typeof forceVal === 'boolean' ? forceVal : !state.settings.livePreview;
    updateSetting('livePreview', next);
    showToast(next ? 'Live WYSIWYG preview enabled' : 'Raw Markdown source mode', 'info', 1600);
  }

  function toggleTypewriter(forceVal) {
    if (!editorCtrl) return;
    const next = typeof forceVal === 'boolean' ? forceVal : !state.settings.typewriter;
    updateSetting('typewriter', next);
    showToast(next ? 'Typewriter scrolling enabled' : 'Typewriter scrolling disabled', 'info', 1600);
  }

  // --- Exports ---
  function exportHtml() {
    const preview = $('preview');
    if (!preview) return;
    const previewEl = $('preview-panel');
    const cs = previewEl ? getComputedStyle(previewEl) : getComputedStyle(document.body);
    const bg = cs.getPropertyValue('--panel-bg').trim() || '#faf9f5';
    const fg = cs.getPropertyValue('--panel-fg').trim() || '#141413';
    const border = cs.getPropertyValue('--panel-border').trim() || '#d1cfc5';
    const accent = cs.getPropertyValue('--panel-accent').trim() || '#b8471d';
    const link = cs.getPropertyValue('--panel-link').trim() || accent;
    const codeBg = cs.getPropertyValue('--panel-code-bg').trim() || '#f0eee6';
    const muted = cs.getPropertyValue('--panel-muted').trim() || '#5e5d59';

    // Clone preview HTML and remove interactive copy buttons
    const clone = preview.cloneNode(true);
    clone.querySelectorAll('.btn-copy-code').forEach((b) => b.remove());

    const title = escapeText(state.currentName.replace(/\.[^.]+$/, ''));
    const htmlOut = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title}</title>
<style>
  :root { --panel-bg:${bg}; --panel-fg:${fg}; --panel-border:${border}; --panel-accent:${accent}; --panel-link:${link}; --panel-code-bg:${codeBg}; --panel-muted:${muted}; }
  body { margin:0; padding:32px 20px; background:var(--panel-bg); color:var(--panel-fg); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; line-height:1.75; }
  main { max-width:820px; margin:0 auto; }
  h1 { color:var(--panel-accent); border-bottom:1px solid var(--panel-border); padding-bottom:0.3em; }
  h2 { border-bottom:1px solid var(--panel-border); padding-bottom:0.25em; }
  a { color:var(--panel-link); text-decoration:none; } a:hover { text-decoration:underline; }
  code { background:var(--panel-code-bg); padding:2px 5px; border-radius:4px; font-family:Consolas,Menlo,monospace; color:var(--panel-accent); }
  .code-block { border:1px solid var(--panel-border); border-radius:8px; overflow:hidden; margin:1em 0; background:var(--panel-code-bg); }
  .code-block-header { padding:6px 12px; font-size:12px; color:var(--panel-muted); border-bottom:1px solid var(--panel-border); }
  pre { margin:0; padding:14px; overflow-x:auto; }
  pre code { background:transparent; color:var(--panel-fg); padding:0; }
  blockquote { border-left:4px solid var(--panel-accent); background:var(--panel-code-bg); margin:1em 0; padding:8px 14px; color:var(--panel-muted); }
  table { width:100%; border-collapse:collapse; margin:1em 0; }
  th, td { border:1px solid var(--panel-border); padding:8px 12px; text-align:left; }
  th { background:var(--panel-code-bg); color:var(--panel-accent); }
  img { max-width:100%; height:auto; border-radius:6px; }
  .mermaid-block svg { max-width:100%; height:auto; display:block; margin:0 auto; }
  .md-frontmatter { display:flex; flex-wrap:wrap; gap:8px; padding:10px 14px; border:1px solid var(--panel-border); border-radius:8px; background:var(--panel-code-bg); margin-bottom:1.5em; font-size:13px; }
  .fm-key { font-weight:600; color:var(--panel-accent); margin-right:6px; }
</style>
</head>
<body><main>${clone.innerHTML}</main></body>
</html>`;

    const blob = new Blob([htmlOut], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${title || 'document'}.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Exported standalone HTML file', 'success');
  }

  function exportMarkdown() {
    if (!editorCtrl) return;
    const blob = new Blob([editorCtrl.getValue()], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = state.currentName.endsWith('.md') ? state.currentName : `${state.currentName}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Exported Markdown source file', 'success');
  }

  // --- Resizers ---
  function bindResizers() {
    const sideResizer = $('resizer-sidebar');
    if (sideResizer) {
      sideResizer.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        sideResizer.setPointerCapture(e.pointerId);
        const onMove = (ev) => {
          state.layout.sidebarWidth = Math.max(180, Math.min(440, ev.clientX));
          applyLayoutVars();
        };
        const onUp = () => {
          sideResizer.removeEventListener('pointermove', onMove);
          sideResizer.removeEventListener('pointerup', onUp);
          saveLayoutPrefs();
        };
        sideResizer.addEventListener('pointermove', onMove);
        sideResizer.addEventListener('pointerup', onUp);
      });
    }

    const splitResizer = $('resizer-split');
    const container = document.querySelector('.editor-preview-container');
    if (splitResizer && container) {
      splitResizer.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        splitResizer.setPointerCapture(e.pointerId);
        const onMove = (ev) => {
          const rect = container.getBoundingClientRect();
          if (rect.width <= 0) return;
          const ratio = (ev.clientX - rect.left) / rect.width;
          state.layout.splitRatio = Math.max(0.25, Math.min(0.75, ratio));
          applyLayoutVars();
        };
        const onUp = () => {
          splitResizer.removeEventListener('pointermove', onMove);
          splitResizer.removeEventListener('pointerup', onUp);
          saveLayoutPrefs();
          scheduleAnchorRebuild();
        };
        splitResizer.addEventListener('pointermove', onMove);
        splitResizer.addEventListener('pointerup', onUp);
      });
    }
  }

  function bindSettingsEvents() {
    $('btn-settings')?.addEventListener('click', () => openSettings(state.settingsTab || 'general'));
    $('btn-close-settings')?.addEventListener('click', closeSettings);
    $('settings-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'settings-modal') closeSettings();
    });

    document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
      btn.addEventListener('click', () => setSettingsTab(btn.dataset.settingsTab));
    });

    // General & Workspace
    $('btn-settings-switch-workspace')?.addEventListener('click', () => {
      switchWorkspaceByPath($('settings-workspace-input')?.value || '');
    });
    $('setting-default-view')?.addEventListener('change', (e) => {
      updateSetting('defaultViewMode', e.target.value);
      setViewMode(e.target.value);
    });
    $('setting-autosave')?.addEventListener('change', (e) => updateSetting('autosave', e.target.checked));
    $('setting-autosave-delay')?.addEventListener('change', (e) => updateSetting('autosaveDelay', Number(e.target.value) || 1500));
    $('setting-auto-reload')?.addEventListener('change', (e) => updateSetting('autoReloadExternal', e.target.checked));
    $('setting-hibernate-on-close')?.addEventListener('change', (e) => updateSetting('hibernateOnClose', e.target.checked));
    $('btn-settings-hibernate-now')?.addEventListener('click', () => {
      closeSettings();
      global.MdApi?.hibernateWindow();
    });

    $('btn-settings-open-nano')?.addEventListener('click', () => {
      closeSettings();
      global.MdApi?.openNanoWindow(null);
    });
    $('btn-settings-open-file')?.addEventListener('click', () => {
      closeSettings();
      $('file-input')?.click();
    });
    $('btn-settings-sample')?.addEventListener('click', () => {
      closeSettings();
      loadSampleDraft();
    });
    $('btn-settings-export-html')?.addEventListener('click', exportHtml);
    $('btn-settings-export-md')?.addEventListener('click', exportMarkdown);
    $('btn-settings-print-pdf')?.addEventListener('click', () => {
      closeSettings();
      window.print();
    });

    // Editor & Writing
    $('setting-live-preview')?.addEventListener('change', (e) => updateSetting('livePreview', e.target.checked));
    $('setting-sync-scroll')?.addEventListener('change', (e) => updateSetting('syncScroll', e.target.checked));
    $('setting-typewriter')?.addEventListener('change', (e) => updateSetting('typewriter', e.target.checked));
    $('setting-focus-mode')?.addEventListener('change', (e) => toggleFocusMode(e.target.checked));
    $('setting-format-bar')?.addEventListener('change', (e) => updateSetting('showFormatBar', e.target.checked));
    $('setting-editor-font-size')?.addEventListener('input', (e) => {
      updateSetting('editorFontSize', Number(e.target.value) || 14);
    });
    $('setting-tab-size')?.addEventListener('change', (e) => {
      updateSetting('tabSize', Number(e.target.value) === 4 ? 4 : 2);
    });
    $('setting-auto-pair')?.addEventListener('change', (e) => updateSetting('autoPair', e.target.checked));
    $('setting-smart-enter')?.addEventListener('change', (e) => updateSetting('smartEnter', e.target.checked));

    // Shortcuts & Config Backup
    $('settings-cmd-filter')?.addEventListener('input', (e) => renderSettingsCommandList(e.target.value));
    $('btn-export-config')?.addEventListener('click', () => {
      const bundle = {
        version: 1,
        settings: state.settings,
        themes: global.MdThemes.getState(),
        layout: state.layout,
      };
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'folio-config.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast('Exported Folio config JSON', 'success');
    });
    $('btn-import-config')?.addEventListener('click', () => $('config-file-input')?.click());
    $('config-file-input')?.addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.target?.result || '{}'));
          if (parsed.settings && typeof parsed.settings === 'object') {
            state.settings = { ...DEFAULT_SETTINGS, ...parsed.settings };
            saveSettings();
            applySettings();
          }
          if (parsed.themes) {
            global.MdThemes.importState(parsed.themes);
          }
          if (parsed.layout && typeof parsed.layout === 'object') {
            if (parsed.layout.sidebarWidth) state.layout.sidebarWidth = Math.max(180, Math.min(440, Number(parsed.layout.sidebarWidth)));
            if (parsed.layout.splitRatio) state.layout.splitRatio = Math.max(0.25, Math.min(0.75, Number(parsed.layout.splitRatio)));
            applyLayoutVars();
            saveLayoutPrefs();
          }
          showToast('Imported and applied config', 'success');
        } catch (err) {
          showToast(`Config parse failed: ${err.message}`, 'error');
        }
      };
      reader.readAsText(f);
      e.target.value = '';
    });
    $('btn-reset-all-settings')?.addEventListener('click', () => {
      if (!window.confirm('Reset all Folio preferences, themes, and typography to defaults?')) return;
      state.settings = { ...DEFAULT_SETTINGS };
      saveSettings();
      applySettings();
      setViewMode(DEFAULT_SETTINGS.defaultViewMode);
      global.MdThemes.resetAll();
      showToast('Restored all default preferences', 'info');
    });
  }

  function bindGlobalUiEvents() {
    // Minimalist Toolbar & Status Bar quick pills
    $('btn-toggle-sidebar')?.addEventListener('click', toggleSidebar);
    $('btn-save')?.addEventListener('click', () => saveCurrentFile(false));
    $('btn-command-palette')?.addEventListener('click', () => openCommandPalette('/'));
    $('btn-nano')?.addEventListener('click', () => global.MdApi?.openNanoWindow(null));
    $('btn-zen')?.addEventListener('click', () => toggleFocusMode());

    $('pill-live')?.addEventListener('click', () => toggleLivePreview());
    $('pill-sync')?.addEventListener('click', () => toggleSyncScroll());
    $('pill-autosave')?.addEventListener('click', () => toggleAutosave());
    $('pill-typewriter')?.addEventListener('click', () => toggleTypewriter());
    $('pill-zen')?.addEventListener('click', () => toggleFocusMode());

    $('file-input')?.addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = (ev) => {
        state.currentPath = null;
        state.currentName = f.name;
        state.diskMtime = null;
        editorCtrl.setValue(String(ev.target?.result || ''));
        setDirty(false);
        updatePreviewNow();
        showToast(`Loaded local file ${f.name}`, 'success');
      };
      reader.readAsText(f);
      e.target.value = '';
    });

    document.querySelectorAll('[data-view-mode]').forEach((btn) => {
      btn.addEventListener('click', () => setViewMode(btn.dataset.viewMode));
    });
    document.querySelectorAll('[data-sidebar-tab]').forEach((btn) => {
      btn.addEventListener('click', () => setSidebarTab(btn.dataset.sidebarTab));
    });

    // Workspace CRUD & Switch
    $('btn-new-file')?.addEventListener('click', () => promptCreateEntry('file'));
    $('btn-new-folder')?.addEventListener('click', () => promptCreateEntry('dir'));
    $('btn-refresh-tree')?.addEventListener('click', refreshTree);
    $('btn-switch-workspace')?.addEventListener('click', () => {
      switchWorkspaceByPath($('workspace-path-input')?.value || '');
    });

    // Search tab
    let searchTimer = null;
    $('search-input')?.addEventListener('input', (e) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => runWorkspaceSearch(e.target.value), 220);
    });

    // Disk conflict banner
    $('btn-disk-reload')?.addEventListener('click', () => {
      if (state.currentPath) openWorkspaceFile(state.currentPath, true);
    });
    $('btn-disk-overwrite')?.addEventListener('click', () => saveCurrentFile(true));
    $('btn-disk-dismiss')?.addEventListener('click', hideDiskChangeBanner);

    // Interactive preview clicks (Copy code, Task checkbox toggle, Lightbox, Double-click jump)
    const preview = $('preview');
    if (preview) {
      preview.addEventListener('click', (e) => {
        const copyBtn = e.target.closest('.btn-copy-code');
        if (copyBtn) {
          const codeEl = copyBtn.closest('.code-block')?.querySelector('pre code');
          if (codeEl && navigator.clipboard) {
            navigator.clipboard.writeText(codeEl.textContent || '').then(() => {
              copyBtn.textContent = 'Copied ✓';
              setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
            }).catch(() => {});
          }
          return;
        }

        const cb = e.target.closest('.md-task-checkbox');
        if (cb) {
          const idx = Number(cb.dataset.taskIndex);
          if (!Number.isNaN(idx)) {
            toggleTaskInMarkdown(idx, cb.checked);
          }
          return;
        }

        const img = e.target.closest('.md-image');
        if (img) {
          const lb = $('image-lightbox');
          const lbImg = $('lightbox-img');
          if (lb && lbImg) {
            lbImg.src = img.src;
            lb.hidden = false;
          }
          return;
        }

        const extLink = e.target.closest('a[href^="http://"], a[href^="https://"]');
        if (extLink && state.desktopMode) {
          e.preventDefault();
          global.MdApi.openExternal(extLink.href);
        }
      });

      preview.addEventListener('dblclick', (e) => {
        const block = e.target.closest('[data-source-line]');
        if (!block || !editorCtrl) return;
        const line = Number(block.dataset.sourceLine || 1);
        if (state.viewMode === 'preview') setViewMode('split');
        activeScrollDriver = 'editor';
        editorCtrl.scrollToLine(line, true);
      });

      preview.addEventListener('load', (e) => {
        if (e.target && e.target.tagName === 'IMG') {
          scheduleAnchorRebuild();
        }
      }, true);

      ['wheel', 'pointerdown', 'touchstart'].forEach((evt) => {
        preview.addEventListener(evt, () => { activeScrollDriver = 'preview'; }, { passive: true });
      });
      preview.addEventListener('scroll', onPreviewScroll, { passive: true });
    }

    const editorScrollEl = editorCtrl ? editorCtrl.getScrollElement() : $('editor');
    if (editorScrollEl) {
      ['wheel', 'pointerdown', 'touchstart', 'keydown'].forEach((evt) => {
        editorScrollEl.addEventListener(evt, () => { activeScrollDriver = 'editor'; }, { passive: true });
      });
      editorScrollEl.addEventListener('scroll', onEditorScroll, { passive: true });
    }

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => scheduleAnchorRebuild());
      if (editorScrollEl) ro.observe(editorScrollEl);
      if (preview) ro.observe(preview);
    }

    // Image Lightbox close
    $('image-lightbox')?.addEventListener('click', () => {
      $('image-lightbox').hidden = true;
    });

    // Slash Command Palette events
    const paletteInput = $('palette-input');
    if (paletteInput) {
      paletteInput.addEventListener('input', (e) => renderPaletteList(e.target.value));
      paletteInput.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          updatePaletteSelection(1);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          updatePaletteSelection(-1);
        } else if (e.key === 'Tab') {
          e.preventDefault();
          const chosen = paletteItems[paletteSelectedIdx];
          if (chosen && typeof chosen.tabComplete === 'function') {
            chosen.tabComplete();
          }
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const chosen = paletteItems[paletteSelectedIdx];
          if (chosen) {
            chosen.run();
          } else if (paletteInput.value.trim().startsWith('/')) {
            closeCommandPalette();
            runSlashCommand(paletteInput.value);
          }
        } else if (e.key === 'Escape') {
          closeCommandPalette();
        }
      });
    }
    $('btn-palette-clear')?.addEventListener('click', () => setPaletteInputAndRender('/'));
    $('command-palette')?.addEventListener('click', (e) => {
      if (e.target.id === 'command-palette') closeCommandPalette();
    });

    bindSettingsEvents();

    // Drag & Drop files
    window.addEventListener('dragover', (e) => {
      e.preventDefault();
      if ($('drop-overlay')) $('drop-overlay').hidden = false;
    });
    window.addEventListener('dragleave', (e) => {
      if (e.relatedTarget === null && $('drop-overlay')) $('drop-overlay').hidden = true;
    });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      if ($('drop-overlay')) $('drop-overlay').hidden = true;
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      if (file.type && file.type.startsWith('image/')) {
        handleImagePaste(file);
        return;
      }
      const reader = new FileReader();
      reader.onload = (ev) => {
        state.currentPath = null;
        state.currentName = file.name;
        state.diskMtime = null;
        editorCtrl.setValue(String(ev.target?.result || ''));
        setDirty(false);
        updatePreviewNow();
        showToast(`Loaded ${file.name}`, 'success');
      };
      reader.readAsText(file);
    });

    // Global keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveCurrentFile(false);
      } else if (mod && e.key === ',') {
        e.preventDefault();
        const sm = $('settings-modal');
        if (sm && sm.hidden) openSettings(state.settingsTab || 'general');
        else closeSettings();
      } else if (mod && (e.key.toLowerCase() === 'p' || (e.shiftKey && e.key.toLowerCase() === 'p'))) {
        e.preventDefault();
        openCommandPalette('');
      } else if (mod && e.key.toLowerCase() === 'k') {
        if (!editorCtrl?.isFocused() || !editorCtrl?.hasSelection()) {
          e.preventDefault();
          openCommandPalette('/');
        }
      } else if (mod && e.key === '\\') {
        e.preventDefault();
        toggleSidebar();
      } else if (!mod && !e.altKey && e.key === '/') {
        const active = document.activeElement;
        const tag = active ? active.tagName : '';
        const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active?.isContentEditable;
        const anyModalOpen = !$('command-palette')?.hidden || !$('settings-modal')?.hidden;
        if (!isEditable && !anyModalOpen) {
          e.preventDefault();
          e.stopPropagation();
          requestAnimationFrame(() => openCommandPalette('/'));
        }
      } else if (e.key === 'Escape') {
        closeCommandPalette();
        closeSettings();
        if ($('image-lightbox')) $('image-lightbox').hidden = true;
      }
    });
  }

  async function init() {
    loadLayoutPrefs();

    const editorEl = $('editor');
    editorCtrl = global.MdEditor.createEditorController(editorEl, {
      hostEl: $('editor-cm6-host'),
      livePreview: state.settings.livePreview,
      getAssetContext: () => ({
        docPath: state.currentPath,
        serverMode: state.serverMode,
        rawUrlPrefix: global.MdApi ? global.MdApi.getRawAssetPrefix() : '/api/raw?path=',
      }),
      onInput(val) {
        setDirty(true);
        scheduleRender();
        scheduleAutosave();
        if (!state.serverMode) {
          try { localStorage.setItem(LS_KEYS.draft, val); } catch (_) {}
        }
      },
      onCursorChange(info) {
        const posEl = $('cursor-pos');
        if (posEl) posEl.textContent = `Ln ${info.line}, Col ${info.col}`;
      },
      onImagePaste: handleImagePaste,
    });

    applySettings();

    global.MdThemes.bindEvents(() => {
      renderMermaidBlocks();
      editorCtrl?.refreshLive();
    });

    bindResizers();
    bindGlobalUiEvents();

    const info = await global.MdApi.detectServer();
    state.serverMode = Boolean(info && info.server_mode);
    state.desktopMode = Boolean(info && info.desktop_mode);
    const desktopSection = $('settings-desktop-section');
    if (desktopSection) desktopSection.hidden = !state.desktopMode;

    if (state.desktopMode) {
      global.MdApi.setHibernateOnClose(state.settings.hibernateOnClose).catch(() => {});
      if (global.__TAURI__?.event?.listen) {
        global.__TAURI__.event.listen('desktop-open-target', async (ev) => {
          const payload = ev && ev.payload ? ev.payload : {};
          if (payload.root) state.workspaceRoot = payload.root;
          syncWorkspaceInputs();
          await refreshTree();
          if (payload.file) {
            await openWorkspaceFile(payload.file, true);
          }
        });
      }
    }

    const badgeText = state.desktopMode
      ? 'Desktop'
      : (state.serverMode ? 'Connected' : 'Offline Mode');
    const settingsStatus = $('settings-server-status');
    if (settingsStatus) {
      settingsStatus.textContent = badgeText;
      settingsStatus.classList.toggle('is-online', state.serverMode);
    }

    if (state.serverMode) {
      state.workspaceRoot = info.root || '';
      syncWorkspaceInputs();
      await refreshTree();
      const lastFile = localStorage.getItem(LS_KEYS.lastFile);
      const flat = flattenFiles(state.tree);
      const cliTarget = info.initial_file && flat.some((f) => f.path === info.initial_file) ? info.initial_file : null;
      const target =
        cliTarget ||
        (lastFile && flat.some((f) => f.path === lastFile) && lastFile) ||
        findFirstMarkdownPath(state.tree);
      if (target) {
        await openWorkspaceFile(target, true);
      } else {
        editorCtrl.setValue(DEFAULT_DRAFT);
        updatePreviewNow();
      }
      startStatPolling();
    } else {
      renderFileTree();
      let offlineDraft = '';
      try { offlineDraft = localStorage.getItem(LS_KEYS.draft) || ''; } catch (_) {}
      editorCtrl.setValue(offlineDraft || DEFAULT_DRAFT);
      setDirty(false);
      updatePreviewNow();
    }
  }

  document.addEventListener('DOMContentLoaded', init);

  global.MdApp = {
    getState: () => state,
    setViewMode,
    openWorkspaceFile,
    saveCurrentFile,
    exportHtml,
    exportMarkdown,
    openCommandPalette,
    openSettings,
    runSlashCommand,
  };
})(typeof window !== 'undefined' ? window : globalThis);
