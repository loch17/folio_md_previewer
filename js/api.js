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

    gitStatus() {
      if (isDesktopMode()) {
        return invokeTauri('api_git_status');
      }
      return requestJson('/api/git/status', { method: 'GET' });
    },

    gitFetch() {
      if (isDesktopMode()) {
        return invokeTauri('api_git_fetch');
      }
      return requestJson('/api/git/fetch', { method: 'POST', body: '{}' });
    },

    gitPull() {
      if (isDesktopMode()) {
        return invokeTauri('api_git_pull');
      }
      return requestJson('/api/git/pull', { method: 'POST', body: '{}' });
    },

    gitPush(message = '', autoCommit = true) {
      if (isDesktopMode()) {
        return invokeTauri('api_git_push', { message, autoCommit });
      }
      return requestJson('/api/git/push', {
        method: 'POST',
        body: JSON.stringify({ message, auto_commit: autoCommit }),
      });
    },

    gitSetRemote(url, initIfNeeded = true) {
      if (isDesktopMode()) {
        return invokeTauri('api_git_set_remote', { url, initIfNeeded });
      }
      return requestJson('/api/git/remote', {
        method: 'POST',
        body: JSON.stringify({ url, init_if_needed: initIfNeeded }),
      });
    },

    gitGetConfig() {
      if (isDesktopMode()) {
        return invokeTauri('api_git_get_config');
      }
      return requestJson('/api/git/config', { method: 'GET' });
    },

    gitSaveConfig(patch = {}) {
      if (isDesktopMode()) {
        return invokeTauri('api_git_save_config', { patch });
      }
      return requestJson('/api/git/config', {
        method: 'POST',
        body: JSON.stringify(patch),
      });
    },

    gitInit(branch = 'main', remoteUrl = '', seedReadme = false) {
      if (isDesktopMode()) {
        return invokeTauri('api_git_init', {
          branch,
          remoteUrl,
          seedReadme,
        });
      }
      return requestJson('/api/git/init', {
        method: 'POST',
        body: JSON.stringify({
          branch,
          remote_url: remoteUrl,
          seed_readme: seedReadme,
        }),
      });
    },

    gitSetupWorkspace(targetDir = '', repoUrl = '', switchWorkspace = true, seedReadme = true, convertObjectFormat = false) {
      if (isDesktopMode()) {
        return invokeTauri('api_git_setup_workspace', {
          targetDir: targetDir || '',
          repoUrl,
          switchWorkspace,
          seedReadme,
          convertObjectFormat: Boolean(convertObjectFormat),
        });
      }
      return requestJson('/api/git/setup', {
        method: 'POST',
        body: JSON.stringify({
          target_dir: targetDir || '',
          repo_url: repoUrl,
          switch_workspace: switchWorkspace,
          seed_readme: seedReadme,
          convert_object_format: Boolean(convertObjectFormat),
        }),
      });
    },
  };

  global.MdApi = MdApi;
})(typeof window !== 'undefined' ? window : globalThis);
