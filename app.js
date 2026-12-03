(function() {
    'use strict';

    // 配置与状态
    const CONFIG = {
        debounceDelay: 150,
        defaultDraft: `# Markdown Work 示例文档

## 功能介绍

这是一个支持离线预览的 Markdown 编辑器。它支持分模块独立配色，你可以自定义工具栏、侧边栏、编辑器以及预览区域的背景色和前景色。

## 代码示例

请查看下方的 JavaScript 代码块：

~~~js
function greet(name) {
    console.log('Hello, ' + name);
}

greet('World');
~~~

## 特性说明

1. **实时预览**：输入 Markdown 时自动渲染 HTML。
2. **拖拽上传**：支持直接将文件拖入编辑区。
3. **导出功能**：可将当前预览内容导出为独立 HTML 文件。
4. **中文支持**：完美渲染中文标题与段落。

## 注意事项

请确保本地配置正确，避免颜色冲突。

| 特性 | 说明 | 状态 |
| :--- | :--- | :---: |
| 语法高亮 | 代码块自动高亮 | ✅ |
| 任务列表 | 支持 GFM 任务列表 (- [x]) | ✅ |

## 任务清单

- [ ] 修复主题同步问题
- [ ] 优化滚动同步逻辑
- [ ] 完善导出功能

## 注意事项

请确保本地配置正确，避免颜色冲突。`,
        storageKeys: {
            draft: 'md_previewer_draft',
            themes: 'md_previewer_themes'
        }
    };

    // DOM 元素引用
    const DOM = {
        editor: document.getElementById('editor'),
        preview: document.getElementById('preview'),
        tocList: document.getElementById('toc-list'),
        wordCount: document.getElementById('word-count'),
        toolbar: document.getElementById('toolbar'),
        tocPanel: document.getElementById('toc-panel'),
        editorPanel: document.getElementById('editor-panel'),
        previewPanel: document.getElementById('preview-panel'),
        body: document.body,
        globalSelect: document.getElementById('select-global-theme'),
        themeDrawer: document.getElementById('theme-drawer'),
        btnThemeStudio: document.getElementById('btn-theme-studio'),
        btnCloseTheme: document.getElementById('btn-close-theme'),
        btnResetThemes: document.getElementById('btn-reset-themes'),
        btnOpenFile: document.getElementById('btn-open-file'),
        fileInput: document.getElementById('file-input'),
        btnSample: document.getElementById('btn-sample'),
        btnToggleToc: document.getElementById('btn-toggle-toc'),
        btnToggleTocBtn: document.getElementById('btn-toggle-toc-btn'),
        btnSyncScroll: document.getElementById('btn-sync-scroll'),
        btnExportHtml: document.getElementById('btn-export-html'),
        dropOverlay: document.getElementById('drop-overlay')
    };

    // 状态变量
    let state = {
        draft: '',
        themes: {},
        syncScrollEnabled: false,
        tocCollapsed: false
    };

    // 初始化全局主题样式映射 (根据 index.html 结构推断 CSS 变量，此处仅做逻辑处理)
    const THEME_PRESETS = {
        light: { bg: '#ffffff', fg: '#333333' },
        dark: { bg: '#1e1e1e', fg: '#d4d4d4' },
        sepia: { bg: '#f4ecd8', fg: '#5b4636' },
        forest: { bg: '#2d3436', fg: '#a7c957' },
        ocean: { bg: '#001e3c', fg: '#7ed6df' },
        'claude-light': { bg: '#faf9f5', fg: '#141413' },
        'claude-dark': { bg: '#262626', fg: '#f0efea' }
    };

    // 面板 ID 映射 (根据 index.html 实际结构)
    const PANEL_ID_MAP = {
        toolbar: 'toolbar',
        toc: 'toc-panel',
        editor: 'editor-panel',
        preview: 'preview-panel'
    };

    // 初始化应用
    function init() {
        loadState();
        applyThemes();
        renderInitialContent();
        setupEventListeners();
    }

    // 加载状态
    function loadState() {
        const savedDraft = localStorage.getItem(CONFIG.storageKeys.draft);
        if (savedDraft) {
            state.draft = savedDraft;
        } else {
            state.draft = CONFIG.defaultDraft;
        }

        const savedThemes = localStorage.getItem(CONFIG.storageKeys.themes);
        if (savedThemes) {
            state.themes = JSON.parse(savedThemes);
        } else {
            state.themes = getDefaultThemes();
        }
    }

    // 获取默认主题结构
    function getDefaultThemes() {
        return {
            global: 'light',
            panels: {
                toolbar: { preset: 'inherit', bg: '', fg: '' },
                toc: { preset: 'inherit', bg: '', fg: '' },
                editor: { preset: 'inherit', bg: '', fg: '' },
                preview: { preset: 'inherit', bg: '', fg: '' }
            }
        };
    }

    // 保存状态
    function saveState() {
        localStorage.setItem(CONFIG.storageKeys.draft, state.draft);
        localStorage.setItem(CONFIG.storageKeys.themes, JSON.stringify(state.themes));
    }

    // 应用主题到 DOM
    function applyThemes() {
        // 全局主题
        const globalTheme = state.themes.global;
        DOM.body.setAttribute('data-global-theme', globalTheme);
        updateGlobalStyles(globalTheme);

        // 面板主题 (从 state.themes.panels 读取)
        Object.keys(state.themes.panels).forEach(key => {
            const panelData = state.themes.panels[key];
            const preset = panelData.preset || 'inherit';
            const bg = panelData.bg;
            const fg = panelData.fg;

            const elId = PANEL_ID_MAP[key] || `panel-${key}`;
            const el = document.getElementById(elId);
            if (el) {
                if (bg !== '') el.style.setProperty('--panel-bg', bg);
                else {
                    el.style.removeProperty('--panel-bg');
                }

                if (fg !== '') el.style.setProperty('--panel-fg', fg);
                else {
                    el.style.removeProperty('--panel-fg');
                }

                el.dataset.panelTheme = preset;
            }
        });

        // 同步 UI 控件值
        if (DOM.globalSelect) {
            DOM.globalSelect.value = state.themes.global || 'light';
        }

        document.querySelectorAll('[data-theme-select]').forEach(select => {
            const panelId = select.dataset.themeSelect;
            if (panelId && state.themes.panels[panelId]) {
                const preset = state.themes.panels[panelId].preset || 'inherit';
                select.value = preset;
            }
        });

        document.querySelectorAll('[data-color-bg]').forEach(input => {
            const panelId = input.dataset.colorBg;
            if (panelId && state.themes.panels[panelId]) {
                const preset = state.themes.panels[panelId].preset || 'inherit';
                let activeThemeName = preset === 'inherit' ? state.themes.global : preset;
                const bg = state.themes.panels[panelId].bg || '';
                
                if (!bg) {
                    const themeData = THEME_PRESETS[activeThemeName];
                    input.value = themeData ? themeData.bg : '';
                } else {
                    input.value = bg;
                }
            }
        });

        document.querySelectorAll('[data-color-fg]').forEach(input => {
            const panelId = input.dataset.colorFg;
            if (panelId && state.themes.panels[panelId]) {
                const preset = state.themes.panels[panelId].preset || 'inherit';
                let activeThemeName = preset === 'inherit' ? state.themes.global : preset;
                const fg = state.themes.panels[panelId].fg || '';
                
                if (!fg) {
                    const themeData = THEME_PRESETS[activeThemeName];
                    input.value = themeData ? themeData.fg : '';
                } else {
                    input.value = fg;
                }
            }
        });
    }

    // 更新全局样式
    function updateGlobalStyles(themeName) {
        const body = DOM.body;
        const themeData = THEME_PRESETS[themeName];
        
        body.setAttribute('data-global-theme', themeName);
    }

    // 渲染初始内容
    function renderInitialContent() {
        DOM.editor.value = state.draft;
        updatePreview();
        updateWordCount();
    }

    // 更新预览
    function updatePreview() {
        const text = DOM.editor.value;
        try {
            if (window.MdParser) {
                DOM.preview.innerHTML = window.MdParser.parseMarkdown(text);
                renderToc(text);
            } else {
                DOM.preview.innerHTML = text;
            }
        } catch (e) {
            DOM.preview.innerHTML = '解析错误';
        }
    }

    // 渲染目录
    function renderToc(text) {
        if (!window.MdParser || !DOM.tocList) return;
        const headings = window.MdParser.extractHeadings(text);
        
        DOM.tocList.innerHTML = '';
        
        if (headings.length === 0) {
            DOM.tocList.innerHTML = '<li><span>暂无目录</span></li>';
            return;
        }

        headings.forEach(h => {
            const li = document.createElement('li');
            const a = document.createElement('a');
            a.href = '#' + h.id.replace('#', '');
            a.textContent = h.text;
            a.onclick = function(e) {
                e.preventDefault();
                const targetId = '#' + h.id.replace('#', '');
                const targetEl = document.querySelector(targetId);
                if (targetEl) {
                    targetEl.scrollIntoView({ behavior: 'smooth' });
                }
            };
            li.appendChild(a);
            DOM.tocList.appendChild(li);
        });
    }

    // 更新字数统计
    function updateWordCount() {
        const text = DOM.editor.value;
        const words = text.trim().split(/\s+/).filter(w => w.length > 0).length;
        const lines = text.split('\n').length;
        DOM.wordCount.textContent = `${words} words / ${lines} lines`;
    }

    // 事件监听设置
    function setupEventListeners() {
        let timeoutId = null;
        DOM.editor.addEventListener('input', function() {
            clearTimeout(timeoutId);
            timeoutId = setTimeout(() => {
                state.draft = this.value;
                updatePreview();
                updateWordCount();
                saveState();
            }, CONFIG.debounceDelay);
        });

        DOM.editor.addEventListener('keydown', function(e) {
            if (e.key === 'Tab') {
                e.preventDefault();
                const start = this.selectionStart;
                const end = this.selectionEnd;
                const text = '  ';
                this.value = this.value.substring(0, start) + text + this.value.substring(end);
                this.selectionStart = this.selectionEnd = start + 2;
            }
        });

        DOM.globalSelect.addEventListener('change', function() {
            const val = this.value;
            state.themes.global = val;
            DOM.body.setAttribute('data-global-theme', val);
            updateGlobalStyles(val);
            saveState();
        });

        DOM.btnThemeStudio.addEventListener('click', function() {
            DOM.themeDrawer.hidden = !DOM.themeDrawer.hidden;
        });
        DOM.btnCloseTheme.addEventListener('click', function() {
            DOM.themeDrawer.hidden = true;
        });
        DOM.btnResetThemes.addEventListener('click', function() {
            if (confirm('确定重置所有主题吗？')) {
                state.themes = getDefaultThemes();
                applyThemes();
                saveState();
            }
        });

        document.querySelectorAll('[data-theme-select]').forEach(select => {
            select.addEventListener('change', function() {
                const panelId = this.dataset.themeSelect;
                const preset = this.value;
                state.themes.panels[panelId] = { preset: preset, bg: '', fg: '' };
                applyThemes();
                saveState();
            });
        });

        document.querySelectorAll('[data-color-bg]').forEach(input => {
            input.addEventListener('input', function() {
                const panelId = this.dataset.colorBg;
                state.themes.panels[panelId].bg = this.value;
                applyThemes();
                saveState();
            });
        });

        document.querySelectorAll('[data-color-fg]').forEach(input => {
            input.addEventListener('input', function() {
                const panelId = this.dataset.colorFg;
                state.themes.panels[panelId].fg = this.value;
                applyThemes();
                saveState();
            });
        });

        document.querySelectorAll('[data-color-clear]').forEach(btn => {
            btn.addEventListener('click', function() {
                const panelId = this.dataset.colorClear;
                const el = document.getElementById(PANEL_ID_MAP[panelId] || `panel-${panelId}`);
                if (el) {
                    el.style.removeProperty('--panel-bg');
                    el.style.removeProperty('--panel-fg');
                    
                    const preset = state.themes.panels[panelId].preset || 'inherit';
                    state.themes.panels[panelId] = { preset: preset, bg: '', fg: '' };
                    
                    applyThemes();
                    saveState();
                }
            });
        });

        DOM.btnOpenFile.addEventListener('click', function() {
            DOM.fileInput.click();
        });

        DOM.fileInput.addEventListener('change', function(e) {
            const file = e.target.files[0];
            if (file) readFile(file);
        });

        window.addEventListener('dragover', handleDragOver);
        window.addEventListener('dragleave', handleDragLeave);
        window.addEventListener('drop', handleDrop);

        DOM.btnSample.addEventListener('click', () => {
            state.draft = CONFIG.defaultDraft;
            DOM.editor.value = state.draft;
            updatePreview();
            updateWordCount();
        });

        DOM.btnToggleToc.addEventListener('click', toggleToc);
        DOM.btnToggleTocBtn.addEventListener('click', toggleToc);
        DOM.btnSyncScroll.addEventListener('click', toggleSyncScroll);
        DOM.btnExportHtml.addEventListener('click', exportHtml);

        // 初始化 TOC 折叠状态
        if (DOM.tocPanel) {
            const tocBtn = document.querySelector('[data-toggle-toc]');
            if (tocBtn) {
                tocBtn.checked = state.tocCollapsed;
            }
        }
    }

    // 处理拖拽过
    function handleDragOver(e) {
        e.preventDefault();
        e.stopPropagation();
        DOM.dropOverlay.hidden = false;
    }

    // 处理拖拽离开
    function handleDragLeave(e) {
        const el = e.target.closest('#editor') || document.getElementById('editor');
        if (el) {
            DOM.dropOverlay.hidden = true;
        }
    }

    // 处理文件拖放
    function handleDrop(e) {
        e.preventDefault();
        e.stopPropagation();
        DOM.dropOverlay.hidden = true;
        
        const file = e.dataTransfer.files[0];
        if (file && (file.type === 'text/plain' || file.name.endsWith('.md') || file.name.endsWith('.markdown'))) {
            readFile(file);
        } else {
            alert('请拖拽 Markdown 文件到编辑区');
        }
    }

    // 读取文件内容
    function readFile(file) {
        const reader = new FileReader();
        reader.onload = function(e) {
            if (e.target.result) {
                state.draft = e.target.result;
                DOM.editor.value = state.draft;
                updatePreview();
                updateWordCount();
                saveState();
            }
        };
        reader.readAsText(file);
    }

    // 导出 HTML
    function exportHtml() {
        const text = DOM.editor.value;
        const htmlContent = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Markdown 预览</title>
</head>
<body>
    <article class="markdown-body">${DOM.preview.innerHTML}</article>
</body>
</html>`;

        const blob = new Blob([htmlContent], { type: 'text/html' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'markdown-preview.html';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    // 切换 TOC 状态
    function toggleToc() {
        state.tocCollapsed = !state.tocCollapsed;
        if (DOM.tocPanel) {
            DOM.tocPanel.classList.toggle('is-collapsed', state.tocCollapsed);
        }
        saveState();
    }

    // 切换滚动同步
    function toggleSyncScroll() {
        state.syncScrollEnabled = !state.syncScrollEnabled;
        const btn = document.getElementById('btn-sync-scroll');
        if (btn) {
            btn.classList.toggle('is-active', state.syncScrollEnabled);
        }
        saveState();

        // 同步滚动监听逻辑
        const editor = DOM.editor;
        const preview = DOM.preview;

        if (state.syncScrollEnabled) {
            // 移除旧的监听器以防止重复绑定（简单检查）
            editor.removeEventListener('scroll', handleEditorScroll);
            preview.removeEventListener('scroll', handlePreviewScroll);

            // 绑定新监听器
            editor.addEventListener('scroll', handleEditorScroll);
            preview.addEventListener('scroll', handlePreviewScroll);
        } else {
            // 移除监听器
            editor.removeEventListener('scroll', handleEditorScroll);
            preview.removeEventListener('scroll', handlePreviewScroll);
        }
    }

    // 内部辅助函数：编辑器滚动同步
    function handleEditorScroll(e) {
        if (!state.syncScrollEnabled) return;
        const scrollTop = e.target.scrollTop;
        const scrollHeight = e.target.scrollHeight - e.target.clientHeight;
        
        // 计算比例因子，防止溢出
        const ratio = Math.max(0, Math.min(1, scrollTop / (scrollHeight - e.target.clientHeight)));
        
        preview.scrollTop = ratio * preview.scrollHeight;
    }

    // 内部辅助函数：预览滚动同步
    function handlePreviewScroll(e) {
        if (!state.syncScrollEnabled) return;
        const scrollTop = e.target.scrollTop;
        const scrollHeight = e.target.scrollHeight - e.target.clientHeight;
        
        // 计算比例因子，防止溢出
        const ratio = Math.max(0, Math.min(1, scrollTop / (scrollHeight - e.target.clientHeight)));
        
        editor.scrollTop = ratio * editor.scrollHeight;
    }

    // 初始化应用
    init();

    // 模块导出（如果需要）
    window.mdPreviewer = {
        CONFIG,
        DOM,
        state,
        THEME_PRESETS,
        PANEL_ID_MAP,
        init,
        loadState,
        saveState,
        applyThemes,
        updateGlobalStyles,
        renderInitialContent,
        updatePreview,
        renderToc,
        updateWordCount,
        toggleToc,
        toggleSyncScroll,
        exportHtml,
        readFile
    };

})();
