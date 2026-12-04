/**
 * js/api.js — Dual-mode workspace backend client (Tauri v2 IPC + server.py HTTP REST).
 */
(function (global) {
  'use strict';

  function getTauriInvoke() {
    return global.__TAURI__ && global.__TAURI__.core && typeof global.__TAURI__.core.invoke === 'function'
      ? global.__TAURI__.core.invoke
      : null;
  }

  function isDesktopMode() {
    return Boolean(getTauriInvoke());
  }

  function parseTauriError(err) {
    const msg = typeof err === 'string' ? err : err?.message || String(err);
    try {
      const parsed = JSON.parse(msg);
      if (parsed && typeof parsed === 'object') {
        const out = new Error(parsed.error || msg);
        out.status = parsed.status || 500;
        out.data = parsed;
        return out;
      }
    } catch (_) {
      // plain string error
    }
    const out = new Error(msg);
    out.status = 500;
    return out;
  }

  async function invokeTauri(cmd, args = {}) {
    const invoke = getTauriInvoke();
    if (!invoke) throw new Error('Tauri runtime is not available');
    try {
      return await invoke(cmd, args);
    } catch (err) {
      throw parseTauriError(err);
    }
  }

  async function requestJson(url, options = {}) {
    const resp = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
    });
    const text = await resp.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (_) {
      data = { error: text };
    }
    if (!resp.ok) {
      const err = new Error(data.error || `HTTP ${resp.status}`);
      err.status = resp.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  const MdApi = {
    isDesktopMode,

    getRawAssetPrefix() {
      return isDesktopMode() ? 'http://mdraw.localhost/?path=' : '/api/raw?path=';
    },

    async detectServer() {
      if (isDesktopMode()) {
        try {
          return await invokeTauri('api_info');
        } catch (_) {
          return { server_mode: false, desktop_mode: true };
        }
      }
      if (window.location.protocol === 'file:') {
        return { server_mode: false, desktop_mode: false };
      }
      try {
        return await requestJson('/api/info', { method: 'GET' });
      } catch (_) {
        return { server_mode: false, desktop_mode: false };
      }
    },

    switchWorkspace(rootPath) {
      if (isDesktopMode()) {
        return invokeTauri('api_switch_workspace', { rootPath });
      }
      return requestJson('/api/workspace', {
        method: 'POST',
        body: JSON.stringify({ root: rootPath }),
      });
    },

    getTree(showAll = false) {
      if (isDesktopMode()) {
        return invokeTauri('api_tree', { showAll });
      }
      const qs = showAll ? '?show_all=1' : '';
      return requestJson(`/api/tree${qs}`, { method: 'GET' });
    },

    readFile(relPath) {
      if (isDesktopMode()) {
        return invokeTauri('api_read_file', { relPath });
      }
      return requestJson(`/api/file?path=${encodeURIComponent(relPath)}`, {
        method: 'GET',
      });
    },

    statFile(relPath) {
      if (isDesktopMode()) {
        return invokeTauri('api_stat_file', { relPath });
      }
      return requestJson(`/api/stat?path=${encodeURIComponent(relPath)}`, {
        method: 'GET',
      });
    },

    saveFile(relPath, content, expectedMtime = null, force = false) {
      if (isDesktopMode()) {
        return invokeTauri('api_save_file', {
          relPath,
          content,
          expectedMtime,
          force,
        });
      }
      return requestJson('/api/file', {
        method: 'PUT',
        body: JSON.stringify({
          path: relPath,
          content,
          expected_mtime: expectedMtime,
          force,
        }),
      });
    },

    createEntry(relPath, type = 'file', content = '') {
      if (isDesktopMode()) {
        return invokeTauri('api_create_entry', {
          relPath,
          entryType: type,
          content,
        });
      }
      return requestJson('/api/file', {
        method: 'POST',
        body: JSON.stringify({ path: relPath, type, content }),
      });
    },

    renameEntry(oldPath, newPath) {
      if (isDesktopMode()) {
        return invokeTauri('api_rename_entry', { oldPath, newPath });
      }
      return requestJson('/api/rename', {
        method: 'POST',
        body: JSON.stringify({ old_path: oldPath, new_path: newPath }),
      });
    },

    deleteEntry(relPath) {
      if (isDesktopMode()) {
        return invokeTauri('api_delete_entry', { relPath });
      }
      return requestJson(`/api/file?path=${encodeURIComponent(relPath)}`, {
        method: 'DELETE',
      });
    },

    uploadAsset(docPath, filename, dataBase64) {
      if (isDesktopMode()) {
        return invokeTauri('api_upload_asset', {
          docPath: docPath || '',
          filename,
          dataBase64,
        });
      }
      return requestJson('/api/assets', {
        method: 'POST',
        body: JSON.stringify({
          doc_path: docPath || '',
          filename,
          data_base64: dataBase64,
        }),
      });
    },

    searchWorkspace(query, limit = 50) {
      if (isDesktopMode()) {
        return invokeTauri('api_search_workspace', { query, limit });
      }
      return requestJson(
        `/api/search?q=${encodeURIComponent(query)}&limit=${limit}`,
        { method: 'GET' }
      );
    },

    hibernateWindow() {
      if (!isDesktopMode()) return Promise.resolve();
      return invokeTauri('api_hibernate');
    },

    setHibernateOnClose(enabled) {
      if (!isDesktopMode()) return Promise.resolve(Boolean(enabled));
      return invokeTauri('api_set_hibernate_on_close', { enabled: Boolean(enabled) });
    },

    openExternal(url) {
      if (!isDesktopMode()) {
        window.open(url, '_blank', 'noopener,noreferrer');
        return Promise.resolve();
      }
      return invokeTauri('api_open_external', { url });
    },

    getNanoInfo() {
      if (isDesktopMode()) {
        return invokeTauri('api_nano_info');
      }
      return this.detectServer();
    },

    openNanoWindow(filePath = null) {
      if (isDesktopMode()) {
        return invokeTauri('api_open_nano', { filePath });
      }
      const qs = filePath ? `?file=${encodeURIComponent(filePath)}` : '';
      window.open(`nano.html${qs}`, 'md_work_nano', 'width=460,height=580,resizable=yes');
      return Promise.resolve();
    },

    openMainWithFile(filePath = null) {
      if (isDesktopMode()) {
        return invokeTauri('api_open_main_with_file', { filePath });
      }
      window.open('index.html', '_blank');
      return Promise.resolve();
    },

    setNanoAlwaysOnTop(enabled) {
      if (!isDesktopMode()) return Promise.resolve(Boolean(enabled));
      return invokeTauri('api_nano_set_always_on_top', { enabled: Boolean(enabled) });
    },

    setNanoSize(width, height) {
      if (!isDesktopMode()) return Promise.resolve();
      return invokeTauri('api_nano_set_size', { width, height });
    },

    getLauncherState() {
      if (isDesktopMode()) {
        return invokeTauri('api_get_launcher_state');
      }
      return this.detectServer().then((info) => ({
        default_root: info?.root || '',
        recent_workspaces: info?.root ? [info.root] : [],
        last_mode: 'main',
      }));
    },

    pickWorkspaceFolder(initialDir = null) {
      if (!isDesktopMode()) return Promise.resolve(null);
      return invokeTauri('api_pick_workspace_folder', { initialDir });
    },

    async launchSession(rootPath, mode = 'main') {
      if (isDesktopMode()) {
        return invokeTauri('api_launch_session', { rootPath, mode });
      }
      const res = await this.switchWorkspace(rootPath);
      window.location.href = mode === 'slip' ? 'nano.html' : 'index.html';
      return res;
    },

    syncThemeBranding(rootEl = document.body) {
      if (!rootEl || typeof getComputedStyle !== 'function') return;
      const cs = getComputedStyle(rootEl);
      const accent = cs.getPropertyValue('--panel-accent').trim() || '#B8471D';
      const onAccent = cs.getPropertyValue('--panel-on-accent').trim() || '#FAF9F5';
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
        `<rect x="2" y="2" width="60" height="60" rx="14" fill="${accent}"/>` +
        `<rect x="5" y="5" width="54" height="54" rx="11" fill="none" stroke="${onAccent}" stroke-opacity="0.22" stroke-width="1.5"/>` +
        `<g fill="none" stroke="${onAccent}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">` +
        `<path d="M36 16H22a4 4 0 0 0-4 4v24a4 4 0 0 0 4 4h20a4 4 0 0 0 4-4V26z"/>` +
        `<path d="M36 16v10h10"/>` +
        `<line x1="25" y1="33" x2="38" y2="33"/>` +
        `<line x1="25" y1="40" x2="33" y2="40"/>` +
        `</g></svg>`;
      const link = document.querySelector('link[rel="icon"]');
      if (link) link.href = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      if (isDesktopMode()) {
        invokeTauri('api_set_theme_accent', { accentHex: accent, onAccentHex: onAccent }).catch(() => {});
      }
    },
  };

  global.MdApi = MdApi;
})(typeof window !== 'undefined' ? window : globalThis);
