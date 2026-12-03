/**
 * js/app.js — Typora-grade Markdown Work workbench orchestrator.
 */
(function (global) {
  'use strict';

  const DEFAULT_DRAFT = `---
title: Markdown Work 工作台指南
author: EdgeAI Workbench
theme: Claude Light / Dark Dimmed
tags: [Markdown, Typora-Grade, Offline-First]
---

# Markdown Work 工作台指南

欢迎使用重构后的 **Markdown Work**——一套集本地工作区管理、双栏源码/阅读视图、数学公式、流程图与分板块独立配色于一体的 Typora 级本地 Markdown 写作与预览工作台。

> [!TIP]
> 按 \`Ctrl+P\`（或 \`Ctrl+K\`）打开**命令面板**，可秒速切换文件、主题、阅读/双栏视图、打字机模式或导出成品。

## 1. 数学公式与排版（KaTeX）

行内公式示例：质能方程 $E = mc^2$ 与欧拉恒等式 $e^{i\\pi} + 1 = 0$。

块级公式示例（高斯积分）：

$$
\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}
$$

## 2. Mermaid 流程图

\`\`\`mermaid
flowchart LR
  A[Markdown 源码] --> B[marked v15 + KaTeX]
  B --> C[DOMPurify 安全净化]
  C --> D[highlight.js + Mermaid SVG]
  D --> E[导出 HTML / 打印 PDF]
\`\`\`

## 3. 代码语法高亮与一键复制

\`\`\`javascript
// 支持按当前主题（Claude Light / Dark 等）自动切换语法配色
function fibonacci(n) {
  if (n <= 1) return n;
  let a = 0, b = 1;
  for (let i = 2; i <= n; i++) [a, b] = [b, a + b];
  return b;
}
console.log('F(10) =', fibonacci(10));
\`\`\`

## 4. 交互式任务清单与表格

试着直接点击右侧预览区里的复选框，左侧源码会同步切换 \`[ ]\` / \`[x]\`：

- [x] 本地目录树直连与原子保存（\`Ctrl+S\`）
- [x] LaTeX 数学公式 + Mermaid 图表 + 代码高亮
- [ ] 在右上角「配色」抽屉混搭各板块主题
- [ ] 双击右侧任意段落反跳左侧对应源码行

| 快捷键 | 功能说明 | 适用范围 |
| :--- | :--- | :--- |
| \`Ctrl+S\` | 保存当前文档到磁盘 | 本地服务模式 |
| \`Ctrl+P\` | 打开命令面板 / 快速跳文件 | 全局 |
| \`Ctrl+F\` / \`Ctrl+H\` | 编辑器内查找与替换 | 编辑区 |
| \`Ctrl+B\` / \`Ctrl+I\` | 加粗 / 斜体 | 编辑区 |

> [!NOTE]
> 如需开启工作区文件树、全文搜索与剪贴板贴图自动存盘，请运行 \`start.ps1\` 或 \`python server.py\`。访问 [Anthropic](https://www.anthropic.com) 了解更多设计灵感。
`;

  const LS_KEYS = {
    draft: 'md_work_offline_draft_v2',
    lastFile: 'md_work_last_file_v2',
    layout: 'md_work_layout_v2',
    autosave: 'md_work_autosave_v2',
  };

  const state = {
    serverMode: false,
    workspaceRoot: '',
    currentPath: null, // POSIX relative path when editing workspace file
    currentName: '未命名文档.md',
    diskMtime: null,
    dirty: false,
    autosave: false,
    viewMode: 'split', // split | preview | editor
    sidebarTab: 'files', // files | outline | search
    sidebarCollapsed: false,
    syncScroll: true,
    focusMode: false,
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

  function loadLayoutPrefs() {
    try {
      const raw = localStorage.getItem(LS_KEYS.layout);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.sidebarWidth) state.layout.sidebarWidth = Math.max(180, Math.min(440, Number(parsed.sidebarWidth)));
        if (parsed.splitRatio) state.layout.splitRatio = Math.max(0.25, Math.min(0.75, Number(parsed.splitRatio)));
        if (parsed.viewMode) state.viewMode = parsed.viewMode;
      }
      state.autosave = localStorage.getItem(LS_KEYS.autosave) === '1';
    } catch (_) {
      // ignore
    }
    applyLayoutVars();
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
    document.title = `${state.dirty ? '● ' : ''}${state.currentName} — Markdown Work`;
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
    if (wcEl) wcEl.textContent = `${words} 词 · ${chars} 字 · ${lines} 行 · ~${minutes} 分钟`;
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
        el.innerHTML = `<pre class="mermaid-error">Mermaid 语法错误：${escapeText(err?.message || String(err))}\n\n${escapeText(code)}</pre>`;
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
      tocList.innerHTML = '<li class="toc-empty">当前文档暂无标题</li>';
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
      });
      preview.innerHTML = html;
      renderMermaidBlocks();
      renderOutline(text);
      scheduleAnchorRebuild();
    } catch (err) {
      preview.innerHTML = `<div class="md-alert md-alert-caution"><div class="md-alert-title">渲染异常</div><div class="md-alert-body">${escapeText(err?.message || String(err))}</div></div>`;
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
    const editorEl = $('editor');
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

    const lines = editorEl.value.split('\n');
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

    // Measure soft-wrapped editor offsets in a single offscreen batch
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
    const anchors = [{ edY: 0, pvY: 0 }];
    for (const entry of chunkEls) {
      const edY = Math.max(0, Math.min(maxEdScroll, entry.div.offsetTop - padTop));
      const pvY = Math.max(0, Math.min(maxPvScroll, entry.pvY));
      const prev = anchors[anchors.length - 1];
      if (edY > prev.edY && pvY > prev.pvY) {
        anchors.push({ edY, pvY });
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

      const editorEl = $('editor');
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

      const editorEl = $('editor');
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
      const wsInput = $('workspace-path-input');
      if (wsInput) wsInput.value = state.workspaceRoot;
      renderFileTree();
    } catch (err) {
      showToast(`刷新目录失败: ${err.message}`, 'error');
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
        '<p><strong>离线单机模式</strong></p>' +
        '<p>双击打开 HTML 时无本地文件服务；运行 <code>start.ps1</code> 或 <code>python server.py</code> 即可浏览完整工作区、<code>Ctrl+S</code> 直存磁盘、剪贴板自动存图与全文检索。</p>' +
        '<p>当前仍可使用拖拽打开本地 <code>.md</code>、<code>Ctrl+V</code> 贴图及导出功能。</p>' +
        '</div>';
      return;
    }

    container.innerHTML = '';
    if (!state.tree || state.tree.length === 0) {
      container.innerHTML = '<div class="toc-empty">工作区暂无 Markdown 文件</div>';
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
      btnRen.textContent = '重命名';
      btnRen.addEventListener('click', (e) => {
        e.stopPropagation();
        promptRenameEntry(node);
      });
      actions.appendChild(btnRen);

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'tree-action-btn tree-action-danger';
      btnDel.textContent = '删除';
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
      const ok = window.confirm(`当前文档「${state.currentName}」有未保存修改，确定放弃修改并打开 ${relPath} 吗？`);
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
      showToast(`打开失败: ${err.message}`, 'error');
    }
  }

  async function saveCurrentFile(force = false) {
    if (!editorCtrl) return;
    const content = editorCtrl.getValue();

    if (!state.serverMode || !state.currentPath) {
      try { localStorage.setItem(LS_KEYS.draft, content); } catch (_) {}
      setDirty(false);
      showToast(state.serverMode ? '请先在左侧新建或选择工作区文件（已暂存本地草稿）' : '已保存到浏览器草稿箱', 'info');
      return;
    }

    try {
      const res = await global.MdApi.saveFile(state.currentPath, content, state.diskMtime, force);
      state.diskMtime = res.mtime;
      setDirty(false);
      hideDiskChangeBanner();
      showToast(`已保存 ${state.currentPath}`, 'success');
    } catch (err) {
      if (err.status === 409) {
        showDiskChangeBanner('磁盘上的文件已被外部修改，请选择「覆盖保存」或「重新载入」');
        showToast('保存冲突：文件在磁盘上已被修改', 'error', 4000);
      } else {
        showToast(`保存失败: ${err.message}`, 'error');
      }
    }
  }

  function scheduleAutosave() {
    if (!state.autosave || !state.serverMode || !state.currentPath) return;
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
      if (state.dirty) saveCurrentFile(false);
    }, 1000);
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
          if (!state.dirty) {
            await openWorkspaceFile(state.currentPath, true);
            showToast(`检测到外部变更，已自动刷新 ${state.currentName}`, 'info');
          } else {
            showDiskChangeBanner('检测到磁盘文件被外部修改，当前编辑区有未保存改动');
          }
        }
      } catch (_) {
        // ignore transient polling failure
      }
    }, 3000);
  }

  async function promptCreateEntry(type) {
    if (!state.serverMode) {
      showToast('离线模式暂不支持新建磁盘文件，请启动 server.py', 'error');
      return;
    }
    const label = type === 'dir' ? '新建文件夹路径（相对工作区）' : '新建 Markdown 文件路径（如 notes/demo.md）';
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
      showToast(`已创建 ${created.path}`, 'success');
    } catch (err) {
      showToast(`创建失败: ${err.message}`, 'error');
    }
  }

  async function promptRenameEntry(node) {
    const nextPath = window.prompt(`重命名「${node.path}」为：`, node.path);
    if (!nextPath || nextPath.trim() === node.path) return;
    try {
      const res = await global.MdApi.renameEntry(node.path, nextPath.trim());
      if (state.currentPath === node.path) {
        state.currentPath = res.new_path;
        state.currentName = res.new_path.split('/').pop();
        setDirty(state.dirty);
      }
      await refreshTree();
      showToast(`已重命名为 ${res.new_path}`, 'success');
    } catch (err) {
      showToast(`重命名失败: ${err.message}`, 'error');
    }
  }

  async function promptDeleteEntry(node) {
    const ok = window.confirm(`确定删除「${node.path}」吗？${node.type === 'dir' ? '（仅允许删除空文件夹）' : ''}`);
    if (!ok) return;
    try {
      await global.MdApi.deleteEntry(node.path);
      if (state.currentPath === node.path) {
        state.currentPath = null;
        state.diskMtime = null;
        setDirty(false);
      }
      await refreshTree();
      showToast(`已删除 ${node.path}`, 'info');
    } catch (err) {
      showToast(`删除失败: ${err.message}`, 'error');
    }
  }

  async function runWorkspaceSearch(query) {
    const box = $('search-results');
    if (!box) return;
    if (!state.serverMode) {
      box.innerHTML = '<div class="toc-empty">工作区全文搜索需配合 server.py 使用</div>';
      return;
    }
    const q = query.trim();
    if (!q) {
      box.innerHTML = '<div class="toc-empty">输入关键词搜索工作区 Markdown 文件</div>';
      return;
    }
    try {
      const data = await global.MdApi.searchWorkspace(q, 60);
      const results = data.results || [];
      box.innerHTML = '';
      if (results.length === 0) {
        box.innerHTML = '<div class="toc-empty">未找到匹配内容</div>';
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
      box.innerHTML = `<div class="toc-empty">搜索出错: ${escapeText(err.message)}</div>`;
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
          showToast(`图片已保存到 ${uploaded.workspace_path}`, 'success');
          return;
        } catch (err) {
          showToast(`图片保存失败，改用内联嵌入: ${err.message}`, 'error');
        }
      }
      editorCtrl.insertText(`![image](${dataUrl})\n`);
      showToast('已内联插入剪贴板图片', 'info');
    };
    reader.readAsDataURL(file);
  }

  // --- Command Palette ---
  function getCommands() {
    return [
      { id: 'cmd-split', group: '视图', title: '切换双栏预览模式 (Split)', run: () => setViewMode('split') },
      { id: 'cmd-preview', group: '视图', title: '切换纯阅读模式 (Preview Only)', run: () => setViewMode('preview') },
      { id: 'cmd-editor', group: '视图', title: '切换纯源码模式 (Editor Only)', run: () => setViewMode('editor') },
      { id: 'cmd-focus', group: '视图', title: '切换专注模式 (Focus Mode)', run: toggleFocusMode },
      { id: 'cmd-typewriter', group: '视图', title: '切换打字机居中模式 (Typewriter)', run: toggleTypewriter },
      { id: 'cmd-sidebar', group: '视图', title: '折叠 / 展开左侧边栏', run: toggleSidebar },
      { id: 'cmd-sync', group: '视图', title: '开启 / 关闭行级同步滚动', run: toggleSyncScroll },
      { id: 'cmd-theme-cl', group: '主题', title: '切换全局主题：Claude Light', run: () => global.MdThemes.setGlobalTheme('claude-light') },
      { id: 'cmd-theme-cd', group: '主题', title: '切换全局主题：Claude Dark Dimmed', run: () => global.MdThemes.setGlobalTheme('claude-dark') },
      { id: 'cmd-theme-studio', group: '主题', title: '打开分板块配色与排版工作室', run: () => { $('theme-drawer').hidden = false; } },
      { id: 'cmd-save', group: '文件', title: '保存当前文件 (Ctrl+S)', run: () => saveCurrentFile(false) },
      { id: 'cmd-new', group: '文件', title: '新建 Markdown 文件', run: () => promptCreateEntry('file') },
      { id: 'cmd-export-html', group: '导出', title: '导出独立 HTML 文档', run: exportHtml },
      { id: 'cmd-export-md', group: '导出', title: '下载 .md 源文件', run: exportMarkdown },
      { id: 'cmd-print', group: '导出', title: '打印 / 导出为 PDF', run: () => window.print() },
    ];
  }

  function openCommandPalette() {
    const modal = $('command-palette');
    const input = $('palette-input');
    if (!modal || !input) return;
    modal.hidden = false;
    input.value = '';
    renderPaletteList('');
    input.focus();
  }

  function closeCommandPalette() {
    const modal = $('command-palette');
    if (modal) modal.hidden = true;
  }

  function renderPaletteList(query) {
    const listEl = $('palette-list');
    if (!listEl) return;
    const q = query.trim().toLowerCase();
    const fileItems = state.serverMode
      ? flattenFiles(state.tree).map((f) => ({
          id: `file-${f.path}`,
          group: '文件',
          title: f.path,
          run: () => openWorkspaceFile(f.path),
        }))
      : [];
    const allItems = [...fileItems, ...getCommands()];
    paletteItems = q
      ? allItems.filter((it) => it.title.toLowerCase().includes(q) || it.group.toLowerCase().includes(q))
      : allItems;
    paletteItems = paletteItems.slice(0, 40);
    paletteSelectedIdx = 0;

    listEl.innerHTML = '';
    if (paletteItems.length === 0) {
      listEl.innerHTML = '<li class="toc-empty">无匹配命令或文件</li>';
      return;
    }
    paletteItems.forEach((it, idx) => {
      const li = document.createElement('li');
      li.className = `palette-item ${idx === 0 ? 'is-selected' : ''}`;
      li.innerHTML = `<span class="palette-group">${escapeText(it.group)}</span><span class="palette-title">${escapeText(it.title)}</span>`;
      li.addEventListener('click', () => {
        closeCommandPalette();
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

  // --- View & Mode Toggles ---
  function setViewMode(mode) {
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
  }

  function toggleSyncScroll() {
    state.syncScroll = !state.syncScroll;
    $('btn-sync-scroll')?.classList.toggle('is-active', state.syncScroll);
    showToast(state.syncScroll ? '已开启行级双向同步滚动' : '已关闭同步滚动', 'info', 1600);
  }

  function toggleFocusMode() {
    state.focusMode = !state.focusMode;
    document.body.classList.toggle('focus-mode', state.focusMode);
    $('btn-focus-mode')?.classList.toggle('is-active', state.focusMode);
  }

  function toggleTypewriter() {
    if (!editorCtrl) return;
    const next = !editorCtrl.isTypewriter();
    editorCtrl.setTypewriter(next);
    $('btn-typewriter')?.classList.toggle('is-active', next);
    showToast(next ? '已开启打字机居中模式' : '已关闭打字机模式', 'info', 1600);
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
<html lang="zh-CN">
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
    showToast('已导出独立 HTML 文件', 'success');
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
    showToast('已导出 Markdown 源文件', 'success');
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

  function bindGlobalUiEvents() {
    // Toolbar & sidebar buttons
    $('btn-toggle-sidebar')?.addEventListener('click', toggleSidebar);
    $('btn-save')?.addEventListener('click', () => saveCurrentFile(false));
    $('btn-autosave')?.addEventListener('click', () => {
      state.autosave = !state.autosave;
      $('btn-autosave')?.classList.toggle('is-active', state.autosave);
      saveLayoutPrefs();
      showToast(state.autosave ? '已开启自动保存' : '已关闭自动保存', 'info', 1600);
    });
    $('btn-sync-scroll')?.addEventListener('click', toggleSyncScroll);
    $('btn-focus-mode')?.addEventListener('click', toggleFocusMode);
    $('btn-typewriter')?.addEventListener('click', toggleTypewriter);
    $('btn-command-palette')?.addEventListener('click', openCommandPalette);
    $('btn-export-html')?.addEventListener('click', exportHtml);
    $('btn-export-md')?.addEventListener('click', exportMarkdown);
    $('btn-print-pdf')?.addEventListener('click', () => window.print());

    $('btn-open-file')?.addEventListener('click', () => $('file-input')?.click());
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
        showToast(`已载入本地文件 ${f.name}`, 'success');
      };
      reader.readAsText(f);
      e.target.value = '';
    });

    $('btn-sample')?.addEventListener('click', () => {
      if (state.dirty && !window.confirm('当前有未保存内容，确定载入功能示例文档吗？')) return;
      state.currentPath = null;
      state.currentName = '示例指南.md';
      state.diskMtime = null;
      editorCtrl.setValue(DEFAULT_DRAFT);
      setDirty(false);
      updatePreviewNow();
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
    $('btn-switch-workspace')?.addEventListener('click', async () => {
      const input = $('workspace-path-input');
      if (!input || !input.value.trim()) return;
      try {
        const res = await global.MdApi.switchWorkspace(input.value.trim());
        state.workspaceRoot = res.root;
        state.currentPath = null;
        state.diskMtime = null;
        await refreshTree();
        showToast(`工作区已切换为 ${res.root}`, 'success');
      } catch (err) {
        showToast(`切换失败: ${err.message}`, 'error');
      }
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
              copyBtn.textContent = '已复制 ✓';
              setTimeout(() => { copyBtn.textContent = '复制'; }, 1500);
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

    const editorEl = $('editor');
    if (editorEl) {
      ['wheel', 'pointerdown', 'touchstart', 'keydown'].forEach((evt) => {
        editorEl.addEventListener(evt, () => { activeScrollDriver = 'editor'; }, { passive: true });
      });
      editorEl.addEventListener('scroll', onEditorScroll, { passive: true });
    }

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => scheduleAnchorRebuild());
      if (editorEl) ro.observe(editorEl);
      if (preview) ro.observe(preview);
    }

    // Image Lightbox close
    $('image-lightbox')?.addEventListener('click', () => {
      $('image-lightbox').hidden = true;
    });

    // Command Palette events
    const paletteInput = $('palette-input');
    if (paletteInput) {
      paletteInput.addEventListener('input', (e) => renderPaletteList(e.target.value));
      paletteInput.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); updatePaletteSelection(1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); updatePaletteSelection(-1); }
        else if (e.key === 'Enter') {
          e.preventDefault();
          const chosen = paletteItems[paletteSelectedIdx];
          closeCommandPalette();
          if (chosen) chosen.run();
        } else if (e.key === 'Escape') {
          closeCommandPalette();
        }
      });
    }
    $('command-palette')?.addEventListener('click', (e) => {
      if (e.target.id === 'command-palette') closeCommandPalette();
    });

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
        showToast(`已载入 ${file.name}`, 'success');
      };
      reader.readAsText(file);
    });

    // Global keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveCurrentFile(false);
      } else if (mod && (e.key.toLowerCase() === 'p' || (e.shiftKey && e.key.toLowerCase() === 'p'))) {
        e.preventDefault();
        openCommandPalette();
      } else if (mod && e.key.toLowerCase() === 'k') {
        const ed = $('editor');
        if (document.activeElement !== ed || ed.selectionStart === ed.selectionEnd) {
          e.preventDefault();
          openCommandPalette();
        }
      } else if (mod && e.key === '\\') {
        e.preventDefault();
        toggleSidebar();
      } else if (e.key === 'Escape') {
        closeCommandPalette();
        if ($('image-lightbox')) $('image-lightbox').hidden = true;
        if ($('theme-drawer')) $('theme-drawer').hidden = true;
      }
    });
  }

  async function init() {
    loadLayoutPrefs();

    const editorEl = $('editor');
    editorCtrl = global.MdEditor.createEditorController(editorEl, {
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

    global.MdThemes.bindEvents(() => {
      renderMermaidBlocks();
    });

    bindResizers();
    bindGlobalUiEvents();

    $('btn-sync-scroll')?.classList.toggle('is-active', state.syncScroll);
    $('btn-autosave')?.classList.toggle('is-active', state.autosave);

    const info = await global.MdApi.detectServer();
    state.serverMode = Boolean(info && info.server_mode);
    const modeBadge = $('server-mode-badge');
    if (modeBadge) {
      modeBadge.textContent = state.serverMode ? '本地工作区已连接' : '离线模式';
      modeBadge.classList.toggle('is-online', state.serverMode);
    }

    if (state.serverMode) {
      state.workspaceRoot = info.root || '';
      await refreshTree();
      const lastFile = localStorage.getItem(LS_KEYS.lastFile);
      const flat = flattenFiles(state.tree);
      const target =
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
  };
})(typeof window !== 'undefined' ? window : globalThis);
