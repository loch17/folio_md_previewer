/**
 * js/api.js — Workspace REST API client for server.py.
 */
(function (global) {
  'use strict';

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
    async detectServer() {
      if (window.location.protocol === 'file:') {
        return { server_mode: false };
      }
      try {
        return await requestJson('/api/info', { method: 'GET' });
      } catch (_) {
        return { server_mode: false };
      }
    },

    switchWorkspace(rootPath) {
      return requestJson('/api/workspace', {
        method: 'POST',
        body: JSON.stringify({ root: rootPath }),
      });
    },

    getTree(showAll = false) {
      const qs = showAll ? '?show_all=1' : '';
      return requestJson(`/api/tree${qs}`, { method: 'GET' });
    },

    readFile(relPath) {
      return requestJson(`/api/file?path=${encodeURIComponent(relPath)}`, {
        method: 'GET',
      });
    },

    statFile(relPath) {
      return requestJson(`/api/stat?path=${encodeURIComponent(relPath)}`, {
        method: 'GET',
      });
    },

    saveFile(relPath, content, expectedMtime = null, force = false) {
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
      return requestJson('/api/file', {
        method: 'POST',
        body: JSON.stringify({ path: relPath, type, content }),
      });
    },

    renameEntry(oldPath, newPath) {
      return requestJson('/api/rename', {
        method: 'POST',
        body: JSON.stringify({ old_path: oldPath, new_path: newPath }),
      });
    },

    deleteEntry(relPath) {
      return requestJson(`/api/file?path=${encodeURIComponent(relPath)}`, {
        method: 'DELETE',
      });
    },

    uploadAsset(docPath, filename, dataBase64) {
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
      return requestJson(
        `/api/search?q=${encodeURIComponent(query)}&limit=${limit}`,
        { method: 'GET' }
      );
    },
  };

  global.MdApi = MdApi;
})(typeof window !== 'undefined' ? window : globalThis);
