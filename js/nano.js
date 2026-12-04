/**
 * js/nano.js — Independent always-on-top Folio Slip quick-note controller.
 */
(function (global) {
  'use strict';

  const LS_NANO_PREFS = 'md_work_nano_v1';
  const LS_NANO_OFFLINE = 'md_work_nano_offline_draft_v1';
  const LS_THEMES = 'md_work_themes_v2';

  const SIZE_PRESETS = {
    S: { width: 360, height: 440, label: 'Note 360×440' },
    M: { width: 460, height: 580, label: 'Card 460×580' },
    L: { width: 740, height: 560, label: 'Page 740×560' },
    W: { width: 520, height: 260, label: 'Bar 520×260' },
  };

  function getTodayNotePath() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `notes/${y}-${m}-${d}.md`;
  }

  function makeInitialTemplate(relPath) {
    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10);
    const title = relPath ? relPath.split('/').pop().replace(/\.[^.]+$/, '') : 'Folio Slip';
    return `# ${title} (${dateStr})\n\n- [ ] `;
  }

  const state = {
    serverMode: false,
    desktopMode: false,
    currentPath: 'inbox.md',
    diskMtime: null,
    dirty: false,
    mode: 'edit', // edit | preview | split
    sizePreset: 'M',
    alwaysOnTop: true,
    livePreview: true,
    compact: false,
    workspaceFiles: [],
  };

  let editorCtrl = null;
  let splitSyncCtrl = null;
  let renderTimer = null;
  let autosaveTimer = null;
  let toastTimer = null;
  let mermaidSeq = 0;

  const $ = (id) => document.getElementById(id);

  function showNanoToast(msg, duration = 1800) {
    const el = $('nano-toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, duration);
  }

  function syncThemeFromStorage() {
    let globalTheme = 'claude-light';
    try {
      const raw = localStorage.getItem(LS_THEMES);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.global) globalTheme = parsed.global;
      }
    } catch (_) {
      // ignore
    }
    document.body.setAttribute('data-global-theme', globalTheme);
    global.MdApi?.syncThemeBranding?.(document.body);
  }

  function isThemeDark() {
    const theme = document.body.getAttribute('data-global-theme') || 'claude-light';
    return ['claude-dark', 'dark', 'forest', 'ocean'].includes(theme);
  }

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(LS_NANO_PREFS);
      if (raw) {
        const p = JSON.parse(raw);
        if (['edit', 'preview', 'split'].includes(p.mode)) state.mode = p.mode;
        if (SIZE_PRESETS[p.sizePreset]) state.sizePreset = p.sizePreset;
        if (typeof p.alwaysOnTop === 'boolean') state.alwaysOnTop = p.alwaysOnTop;
        if (typeof p.livePreview === 'boolean') state.livePreview = p.livePreview;
        if (typeof p.compact === 'boolean') state.compact = p.compact;
        if (typeof p.lastFile === 'string' && p.lastFile.trim()) state.currentPath = p.lastFile.trim();
      }
    } catch (_) {
      // ignore
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(
        LS_NANO_PREFS,
        JSON.stringify({
          mode: state.mode,
          sizePreset: state.sizePreset,
          alwaysOnTop: state.alwaysOnTop,
          livePreview: state.livePreview,
          compact: state.compact,
          lastFile: state.currentPath,
        })
      );
    } catch (_) {
      // ignore
    }
  }

  function setDirty(dirty) {
    state.dirty = Boolean(dirty);
    const dot = $('nano-dirty-dot');
    if (dot) dot.hidden = !state.dirty;
    const saveBtn = $('btn-nano-save');
    if (saveBtn) saveBtn.classList.toggle('has-dirty', state.dirty);
    const status = $('nano-save-status');
    if (status && state.dirty) status.textContent = 'Unsaved…';
    document.title = `${state.dirty ? '● ' : ''}${state.currentPath} — Folio Slip`;
  }

  function updateStats(text) {
    const str = String(text || '');
    const cjk = (str.match(/[\u4e00-\u9fa5]/g) || []).length;
    const latin = (str.replace(/[\u4e00-\u9fa5]/g, ' ').trim().match(/\b[A-Za-z0-9_'-]+\b/g) || []).length;
    const words = cjk + latin;
    const lines = str ? str.split('\n').length : 0;
    const statsEl = $('nano-stats');
    if (statsEl) statsEl.textContent = `${words} words · ${str.length} chars · ${lines} lines`;
  }

  function applyMode(mode, persist = true) {
    if (!['edit', 'preview', 'split'].includes(mode)) return;
    state.mode = mode;
    const body = $('nano-body');
    if (body) {
      body.classList.remove('mode-edit', 'mode-preview', 'mode-split');
      body.classList.add(`mode-${mode}`);
    }
    document.querySelectorAll('[data-nano-mode]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.nanoMode === mode);
    });
    if (mode !== 'edit') {
      renderPreviewNow();
    }
    if (mode === 'split') {
      splitSyncCtrl?.scheduleRebuild();
    }
    if (persist) savePrefs();
  }

  function applySizePreset(presetKey, resizeWindow = true) {
    const spec = SIZE_PRESETS[presetKey] || SIZE_PRESETS.M;
    const key = SIZE_PRESETS[presetKey] ? presetKey : 'M';
    state.sizePreset = key;

    document.querySelectorAll('[data-nano-size]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.nanoSize === key);
    });

    document.documentElement.style.setProperty('--nano-preview-w', `${spec.width}px`);
    document.documentElement.style.setProperty('--nano-preview-h', `${spec.height}px`);

    if (resizeWindow) {
      if (state.desktopMode && global.MdApi?.setNanoSize) {
        global.MdApi.setNanoSize(spec.width, spec.height).catch(() => {});
      }
      showNanoToast(`Size: ${spec.label}`, 1300);
    }
    savePrefs();
  }

  function applyCompact(enabled, persist = true) {
    state.compact = Boolean(enabled);
    const shell = $('nano-shell');
    if (shell) shell.classList.toggle('is-compact', state.compact);
    const btn = $('btn-nano-compact');
    if (btn) {
      btn.classList.toggle('is-active', state.compact);
      btn.setAttribute('aria-pressed', state.compact ? 'true' : 'false');
      btn.title = state.compact ? 'Expand toolbar strip (Alt+C)' : 'Compact strip (Alt+C)';
    }
    if (persist) savePrefs();
  }

  function applyLivePreview(enabled, persist = true) {
    state.livePreview = Boolean(enabled);
    const liveBtn = $('btn-nano-live');
    if (liveBtn) liveBtn.classList.toggle('is-active', state.livePreview);
    if (editorCtrl && typeof editorCtrl.setLivePreview === 'function') {
      editorCtrl.setLivePreview(state.livePreview);
    }
    if (persist) savePrefs();
  }

  function applyAlwaysOnTop(enabled, applyNative = true) {
    state.alwaysOnTop = Boolean(enabled);
    const pinBtn = $('btn-nano-pin');
    if (pinBtn) {
      pinBtn.classList.toggle('is-active', state.alwaysOnTop);
      pinBtn.textContent = state.alwaysOnTop ? 'Pinned' : 'Pin';
    }
    if (applyNative && state.desktopMode && global.MdApi?.setNanoAlwaysOnTop) {
      global.MdApi.setNanoAlwaysOnTop(state.alwaysOnTop).catch(() => {});
    }
    savePrefs();
  }

  function applyLivePreview(enabled, persist = true) {
    state.livePreview = Boolean(enabled);
    const liveBtn = $('btn-nano-live');
    if (liveBtn) liveBtn.classList.toggle('is-active', state.livePreview);
    if (editorCtrl && typeof editorCtrl.setLivePreview === 'function') {
      editorCtrl.setLivePreview(state.livePreview);
    }
    if (persist) savePrefs();
  }

  async function renderMermaidBlocks() {
    const mermaidObj = global.mermaid;
    const preview = $('nano-preview');
    if (!mermaidObj || !preview) return;
    const blocks = preview.querySelectorAll('.mermaid-block');
    if (blocks.length === 0) return;

    const seq = ++mermaidSeq;
    try {
      mermaidObj.initialize({
        startOnLoad: false,
        theme: isThemeDark() ? 'dark' : 'default',
        securityLevel: 'strict',
      });
    } catch (_) {}

    for (let i = 0; i < blocks.length; i++) {
      if (seq !== mermaidSeq) return;
      const el = blocks[i];
      const code = el.dataset.mermaidCode || '';
      try {
        const res = await mermaidObj.render(`nano-mermaid-${seq}-${i}`, code);
        if (seq !== mermaidSeq) return;
        el.innerHTML = res.svg;
        el.classList.add('is-rendered');
      } catch (err) {
        el.innerHTML = `<pre class="mermaid-error">Mermaid syntax error: ${String(err?.message || err)}</pre>`;
      }
    }
    splitSyncCtrl?.scheduleRebuild();
  }

  function renderPreviewNow() {
    if (!editorCtrl || !global.MdParser) return;
    const text = editorCtrl.getValue();
    updateStats(text);
    const preview = $('nano-preview');
    if (!preview) return;
    if (state.mode === 'edit') return;

    try {
      preview.innerHTML = global.MdParser.parseMarkdown(text, {
        docPath: state.currentPath,
        serverMode: state.serverMode,
        rawUrlPrefix: global.MdApi ? global.MdApi.getRawAssetPrefix() : '/api/raw?path=',
      });
      renderMermaidBlocks();
      splitSyncCtrl?.scheduleRebuild();
    } catch (err) {
      preview.textContent = `Render error: ${err?.message || String(err)}`;
    }
  }

  function scheduleRender() {
    if (editorCtrl) updateStats(editorCtrl.getValue());
    if (state.mode === 'edit') return;
    clearTimeout(renderTimer);
    renderTimer = setTimeout(renderPreviewNow, 110);
  }

  function flattenTreeFiles(nodes, out = []) {
    for (const n of nodes || []) {
      if (n.type === 'file') out.push(n.path);
      else if (n.type === 'dir' && n.children) flattenTreeFiles(n.children, out);
    }
    return out;
  }

  function rebuildFileSelect() {
    const sel = $('nano-file-select');
    if (!sel) return;
    const todayPath = getTodayNotePath();
    const builtins = [
      { value: todayPath, label: `Daily Slip (${todayPath})` },
      { value: 'inbox.md', label: 'Inbox (inbox.md)' },
    ];
    const seen = new Set(builtins.map((b) => b.value));
    if (state.currentPath && !seen.has(state.currentPath)) {
      builtins.unshift({ value: state.currentPath, label: state.currentPath });
      seen.add(state.currentPath);
    }

    sel.innerHTML = '';
    builtins.forEach((item) => {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.label;
      sel.appendChild(opt);
    });

    if (state.workspaceFiles.length > 0) {
      const group = document.createElement('optgroup');
      group.label = 'Workspace Files';
      state.workspaceFiles.forEach((p) => {
        if (seen.has(p)) return;
        seen.add(p);
        const opt = document.createElement('option');
        opt.value = p;
        opt.textContent = p;
        group.appendChild(opt);
      });
      if (group.children.length > 0) sel.appendChild(group);
    }

    sel.value = state.currentPath;
  }

  async function openNanoFile(relPath) {
    const target = String(relPath || 'inbox.md').trim();
    state.currentPath = target;
    savePrefs();
    rebuildFileSelect();

    if (!state.serverMode) {
      let offline = '';
      try { offline = localStorage.getItem(LS_NANO_OFFLINE) || ''; } catch (_) {}
      editorCtrl.setValue(offline || makeInitialTemplate(target));
      state.diskMtime = null;
      setDirty(false);
      updateStats(editorCtrl.getValue());
      renderPreviewNow();
      return;
    }

    try {
      const doc = await global.MdApi.readFile(target);
      state.diskMtime = doc.mtime;
      editorCtrl.setValue(doc.content);
      setDirty(false);
      const status = $('nano-save-status');
      if (status) status.textContent = 'Loaded';
      updateStats(doc.content);
      renderPreviewNow();
    } catch (err) {
      if (err.status === 404) {
        state.diskMtime = null;
        editorCtrl.setValue(makeInitialTemplate(target));
        setDirty(false);
        const status = $('nano-save-status');
        if (status) status.textContent = 'New slip (created on edit)';
        updateStats(editorCtrl.getValue());
        renderPreviewNow();
      } else {
        showNanoToast(`Open failed: ${err.message}`);
      }
    }
  }

  async function saveNanoFile(quiet = false) {
    if (!editorCtrl) return;
    const content = editorCtrl.getValue();

    if (!state.serverMode) {
      try { localStorage.setItem(LS_NANO_OFFLINE, content); } catch (_) {}
      setDirty(false);
      const status = $('nano-save-status');
      if (status) status.textContent = 'Draft cached';
      if (!quiet) showNanoToast('Saved draft to local browser storage');
      return;
    }

    try {
      const force = state.diskMtime === null;
      const res = await global.MdApi.saveFile(state.currentPath, content, state.diskMtime, force);
      state.diskMtime = res.mtime;
      setDirty(false);
      const status = $('nano-save-status');
      if (status) {
        const hhmm = new Date().toTimeString().slice(0, 5);
        status.textContent = `Saved ${hhmm}`;
      }
      if (!state.workspaceFiles.includes(state.currentPath)) {
        state.workspaceFiles.push(state.currentPath);
        rebuildFileSelect();
      }
      if (!quiet) showNanoToast(`Saved ${state.currentPath}`);
    } catch (err) {
      if (err.status === 409) {
        const res = await global.MdApi.saveFile(state.currentPath, content, null, true);
        state.diskMtime = res.mtime;
        setDirty(false);
        if (!quiet) showNanoToast('Overwrote file with latest changes');
      } else {
        showNanoToast(`Save failed: ${err.message}`);
      }
    }
  }

  function scheduleAutosave() {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
      if (state.dirty) saveNanoFile(true);
    }, 800);
  }

  function insertTimestampSection() {
    if (!editorCtrl) return;
    if (state.mode === 'preview') applyMode('split');
    const now = new Date();
    const stamp = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const val = editorCtrl.getValue();
    const prefix = val && !val.endsWith('\n') ? '\n\n' : (val && !val.endsWith('\n\n') ? '\n' : '');
    const snippet = `${prefix}### ${stamp} `;
    editorCtrl.insertText(snippet, val.length, val.length, snippet.length, snippet.length);
  }

  function toggleTaskInMarkdown(taskIndex, checked) {
    if (!editorCtrl) return;
    const lines = editorCtrl.getValue().split('\n');
    let inFence = false;
    let fenceChar = '';
    let seen = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
      if (fenceMatch) {
        const ch = fenceMatch[1][0];
        if (!inFence) { inFence = true; fenceChar = ch; }
        else if (ch === fenceChar) inFence = false;
        continue;
      }
      if (inFence) continue;
      const m = line.match(/^(\s*(?:[-*+]|\d+\.)\s+\[)([ xX])(\]\s*.*)$/);
      if (m) {
        if (seen === taskIndex) {
          lines[i] = `${m[1]}${checked ? 'x' : ' '}${m[3]}`;
          editorCtrl.setValue(lines.join('\n'));
          setDirty(true);
          scheduleAutosave();
          renderPreviewNow();
          return;
        }
        seen++;
      }
    }
  }

  function handleImagePaste(file) {
    const reader = new FileReader();
    reader.onload = async (ev) => {
      const dataUrl = String(ev.target?.result || '');
      if (!dataUrl) return;
      if (state.serverMode) {
        try {
          const uploaded = await global.MdApi.uploadAsset(
            state.currentPath || '',
            file.name || 'nano_paste.png',
            dataUrl
          );
          editorCtrl.insertText(`![image](${uploaded.rel_url})\n`);
          showNanoToast(`Image saved to ${uploaded.workspace_path}`);
          return;
        } catch (err) {
          showNanoToast(`Image upload failed, embedded inline: ${err.message}`);
        }
      }
      editorCtrl.insertText(`![image](${dataUrl})\n`);
    };
    reader.readAsDataURL(file);
  }

  function bindEvents() {
    $('nano-file-select')?.addEventListener('change', async (e) => {
      if (state.dirty) await saveNanoFile(true);
      await openNanoFile(e.target.value);
    });

    $('btn-nano-pin')?.addEventListener('click', () => {
      applyAlwaysOnTop(!state.alwaysOnTop, true);
      showNanoToast(state.alwaysOnTop ? 'Pinned on top' : 'Unpinned', 1400);
    });

    $('btn-nano-compact')?.addEventListener('click', () => {
      applyCompact(!state.compact, true);
      showNanoToast(state.compact ? 'Compact mode enabled' : 'Expanded toolbar strip', 1400);
    });

    $('btn-nano-live')?.addEventListener('click', () => {
      applyLivePreview(!state.livePreview, true);
      showNanoToast(state.livePreview ? 'Live WYSIWYG enabled' : 'Raw Markdown source', 1400);
    });

    $('btn-nano-open-main')?.addEventListener('click', async () => {
      if (state.dirty) await saveNanoFile(true);
      if (global.MdApi?.openMainWithFile) {
        await global.MdApi.openMainWithFile(state.currentPath);
      }
    });

    document.querySelectorAll('[data-nano-mode]').forEach((btn) => {
      btn.addEventListener('click', () => applyMode(btn.dataset.nanoMode, true));
    });

    document.querySelectorAll('[data-nano-size]').forEach((btn) => {
      btn.addEventListener('click', () => applySizePreset(btn.dataset.nanoSize, true));
    });

    $('btn-nano-timestamp')?.addEventListener('click', insertTimestampSection);
    $('btn-nano-save')?.addEventListener('click', () => saveNanoFile(false));

    const preview = $('nano-preview');
    if (preview) {
      preview.addEventListener('click', (e) => {
        const copyBtn = e.target.closest('.btn-copy-code');
        if (copyBtn) {
          const codeEl = copyBtn.closest('.code-block')?.querySelector('pre code');
          if (codeEl && navigator.clipboard) {
            navigator.clipboard.writeText(codeEl.textContent || '').then(() => {
              copyBtn.textContent = 'Copied ✓';
              setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1400);
            }).catch(() => {});
          }
          return;
        }
        const cb = e.target.closest('.md-task-checkbox');
        if (cb) {
          const idx = Number(cb.dataset.taskIndex);
          if (!Number.isNaN(idx)) toggleTaskInMarkdown(idx, cb.checked);
          return;
        }
        const ext = e.target.closest('a[href^="http://"], a[href^="https://"]');
        if (ext && state.desktopMode) {
          e.preventDefault();
          global.MdApi.openExternal(ext.href);
        }
      });

      preview.addEventListener('dblclick', (e) => {
        const block = e.target.closest('[data-source-line]');
        if (!block || !editorCtrl) return;
        const line = Number(block.dataset.sourceLine || 1);
        if (state.mode === 'preview') applyMode('split', true);
        splitSyncCtrl?.setDriver('editor');
        editorCtrl.scrollToLine(line, true);
      });
    }

    splitSyncCtrl = global.MdEditor.createSplitScrollSync({
      editorCtrl,
      getPreviewEl: () => $('nano-preview'),
      isEnabled: () => state.mode === 'split',
    });
    splitSyncCtrl.bind();

    window.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveNanoFile(false);
      } else if (mod && e.key === 'Enter') {
        e.preventDefault();
        insertTimestampSection();
      } else if (e.altKey && !mod) {
        const k = e.key.toLowerCase();
        if (k === '1') { e.preventDefault(); applySizePreset('S', true); }
        else if (k === '2') { e.preventDefault(); applySizePreset('M', true); }
        else if (k === '3') { e.preventDefault(); applySizePreset('L', true); }
        else if (k === '4') { e.preventDefault(); applySizePreset('W', true); }
        else if (k === 't') {
          e.preventDefault();
          applyAlwaysOnTop(!state.alwaysOnTop, true);
          showNanoToast(state.alwaysOnTop ? 'Pinned on top' : 'Unpinned', 1400);
        } else if (k === 'c') {
          e.preventDefault();
          applyCompact(!state.compact, true);
          showNanoToast(state.compact ? 'Compact mode enabled' : 'Expanded toolbar strip', 1400);
        } else if (k === 'v') {
          e.preventDefault();
          const order = ['edit', 'preview', 'split'];
          const next = order[(order.indexOf(state.mode) + 1) % order.length];
          applyMode(next, true);
        } else if (k === 'l') {
          e.preventDefault();
          applyLivePreview(!state.livePreview, true);
          showNanoToast(state.livePreview ? 'Live WYSIWYG enabled' : 'Raw Markdown source', 1400);
        }
      }
    });

    window.addEventListener('storage', (e) => {
      if (e.key === LS_THEMES) {
        syncThemeFromStorage();
        renderMermaidBlocks();
        editorCtrl?.refreshLive();
      }
    });
  }

  async function init() {
    syncThemeFromStorage();
    loadPrefs();

    editorCtrl = global.MdEditor.createEditorController($('nano-editor'), {
      hostEl: $('nano-cm6-host'),
      livePreview: state.livePreview,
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
          try { localStorage.setItem(LS_NANO_OFFLINE, val); } catch (_) {}
        }
      },
      onGeometryChange() {
        splitSyncCtrl?.handleEditorGeometryChange();
      },
      onImagePaste: handleImagePaste,
    });

    bindEvents();

    const info = await global.MdApi.getNanoInfo();
    state.serverMode = Boolean(info && info.server_mode);
    state.desktopMode = Boolean(info && info.desktop_mode);
    document.body.classList.toggle('is-desktop', state.desktopMode);

    if (state.serverMode) {
      try {
        const treeRes = await global.MdApi.getTree(false);
        state.workspaceFiles = flattenTreeFiles(treeRes.tree || []);
      } catch (_) {
        state.workspaceFiles = [];
      }
    }

    const urlParams = new URLSearchParams(window.location.search);
    const paramFile = urlParams.get('file');
    const initialTarget = (info && info.initial_file) || paramFile || state.currentPath || 'inbox.md';

    applyMode(state.mode, false);
    applyCompact(state.compact, false);
    applyLivePreview(state.livePreview, false);
    applySizePreset(state.sizePreset, state.desktopMode);
    applyAlwaysOnTop(state.alwaysOnTop, state.desktopMode);
    await openNanoFile(initialTarget);

    if (state.desktopMode && global.__TAURI__?.event?.listen) {
      global.__TAURI__.event.listen('nano-open-target', async (ev) => {
        const payload = ev && ev.payload ? ev.payload : {};
        if (payload.file) {
          if (state.dirty) await saveNanoFile(true);
          await openNanoFile(payload.file);
        }
      });
    }
  }

  document.addEventListener('DOMContentLoaded', init);

  global.MdNano = {
    getState: () => state,
    applyMode,
    applyCompact,
    applySizePreset,
    applyAlwaysOnTop,
    openNanoFile,
    saveNanoFile,
    insertTimestampSection,
  };
})(typeof window !== 'undefined' ? window : globalThis);
