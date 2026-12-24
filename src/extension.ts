import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { randomBytes } from 'crypto';
import { escapeHtml, renderInline, resolveLocalImage, safeExternalUrl, validPreviewMessage, markdownImageUrl, markdownLocalImage, formatSelectedText, resizeImageMarkup, ImageLocation } from './previewSecurity';
import { readClipboardImage, isPngFile } from './clipboardImage';

interface ImageEditTarget { line: number; start: number; source: string; }
let previewImageSnapshot: { context: string; panel: vscode.WebviewPanel; document: vscode.TextDocument; version: number; targets: Map<string, ImageEditTarget> } | undefined;
let currentPanel: vscode.WebviewPanel | undefined = undefined;
let currentDocument: vscode.TextDocument | undefined = undefined;
let currentEditor: vscode.TextEditor | undefined = undefined;
// 预览区驱动编辑器滚动时，临时忽略编辑器可见区域变化，避免循环同步
let isSyncingEditorFromPreview = false;
let editorSyncLockTimeout: NodeJS.Timeout | undefined;
// 滚动同步开关
let scrollSyncEnabled = true;
type ScrollSyncSource = 'editor' | 'preview';
let activeScrollSyncSource: ScrollSyncSource = 'editor';
// 正在编辑的标志，编辑时不触发滚动同步
let isEditing = false;
let editingTimeout: NodeJS.Timeout | undefined;
let visibleSyncTimer: NodeJS.Timeout | undefined;
let pendingTopLine: number | undefined;
let lastCursorSyncAt = 0;

interface EditTarget {
    editor: vscode.TextEditor;
    document: vscode.TextDocument;
    version: number;
    selection: vscode.Selection;
    active: Pick<vscode.Position, "line" | "character">;
    anchor: Pick<vscode.Position, "line" | "character">;
    context?: string;
    panel?: vscode.WebviewPanel;
}
function captureEditTarget(editor: vscode.TextEditor, context?: string): EditTarget {
    const selection = editor.selection;
    const active = selection.active;
    const anchor = selection.anchor ?? active;
    return { editor, document: editor.document, version: editor.document.version, selection,
        active: { line: active.line, character: active.character }, anchor: { line: anchor.line, character: anchor.character },
        context, panel: context ? currentPanel : undefined };
}
function samePosition(a: Pick<vscode.Position, "line" | "character">, b: Pick<vscode.Position, "line" | "character">): boolean {
    return a.line === b.line && a.character === b.character;
}
function validEditTarget(target: EditTarget): boolean {
    const { editor, document } = target;
    if (document.isClosed || editor.document !== document || document.version !== target.version ||
        !samePosition(editor.selection.active, target.active) || !samePosition(editor.selection.anchor ?? editor.selection.active, target.anchor)) return false;
    return target.context ? currentPanel === target.panel && currentEditor === editor && currentDocument === document &&
        previewImageSnapshot?.context === target.context && previewImageSnapshot.version === document.version
        : vscode.window.activeTextEditor === editor;
}
function postSyncMessage(line: number, mode: 'cursor' | 'top') {
    const snapshot = previewImageSnapshot;
    if (snapshot && snapshot.panel === currentPanel && snapshot.document === currentDocument) {
        snapshot.panel.webview.postMessage({ command: 'syncScroll', line, mode, context: snapshot.context });
    }
}

function cancelVisibleSync() {
    if (visibleSyncTimer) clearTimeout(visibleSyncTimer);
    visibleSyncTimer = undefined;
    pendingTopLine = undefined;
}

function syncEditorCursor(editor: vscode.TextEditor) {
    if (scrollSyncEnabled) {
        cancelVisibleSync();
        lastCursorSyncAt = Date.now();
        setActiveScrollSyncSource('editor');
    }
    postSyncMessage(editor.selection.active.line, 'cursor');
}
let contextExtensionUri: vscode.Uri;

export function activate(context: vscode.ExtensionContext) {
    contextExtensionUri = context.extensionUri;
    console.log('MD View extension is now active!');

    // 注册打开预览命令
    const openPreviewCommand = vscode.commands.registerCommand('md-view.openPreview', () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.languageId !== 'markdown') {
            vscode.window.showWarningMessage('请先打开一个 Markdown 文件');
            return;
        }
        openPreviewPanel(context, editor.document);
    });

    // 注册智能粘贴命令 - Ctrl+V
    const smartPasteCommand = vscode.commands.registerCommand('md-view.smartPaste', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.languageId !== 'markdown') {
            // 不是 markdown 文件，执行默认粘贴
            await vscode.commands.executeCommand('editor.action.clipboardPasteAction');
            return;
        }
        await smartPaste(editor);
    });

    const insertImageFromFileCommand = vscode.commands.registerCommand('md-view.insertImageFromFile', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.languageId !== 'markdown') {
            vscode.window.showWarningMessage('请先打开一个 Markdown 文件');
            return;
        }
        const target = captureEditTarget(editor);
        const result = await insertImageFromFileAndGetMarkdown(target.document, () => validEditTarget(target));
        if (result) await insertMarkdownAtCursorAndRefreshPreview(target, result.markdown);
    });

    // 监听文档变化，实时更新预览
    const onDocumentChange = vscode.workspace.onDidChangeTextDocument((e) => {
        if (currentPanel && e.document === currentDocument) {
            // 设置编辑标志，防止输入时触发滚动同步
            isEditing = true;
            cancelVisibleSync();
            if (editingTimeout) {
                clearTimeout(editingTimeout);
            }
            editingTimeout = setTimeout(() => {
                isEditing = false;
            }, 120);
            
            updatePreview(e.document, currentPanel);
        }
    });

    // 监听活动编辑器变化
    const onEditorChange = vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor && editor.document.languageId === 'markdown' && editor !== currentEditor) {
            cancelVisibleSync();
            clearEditorSyncLock();
            currentEditor = editor;
            currentDocument = editor.document;
            if (currentPanel) {
                currentPanel.webview.options = {
                    enableScripts: true,
                    localResourceRoots: getWebviewLocalResourceRoots(editor.document)
                };
                setActiveScrollSyncSource('editor');
                updatePreview(editor.document, currentPanel, editor.selection.active.line);
            }
        }
    });

    // Cursor moves and scrolling are distinct: a click/selection must reveal its
    // actual source line, even when the editor's visible range did not change.
    const onSelectionChange = vscode.window.onDidChangeTextEditorSelection(e => {
        if (!currentPanel || e.textEditor !== currentEditor || e.textEditor.document !== currentDocument) return;
        if (activeScrollSyncSource === 'preview' && e.kind === undefined && vscode.window.activeTextEditor !== currentEditor) return;
        if (isSyncingEditorFromPreview && e.kind !== vscode.TextEditorSelectionChangeKind.Mouse && e.kind !== vscode.TextEditorSelectionChangeKind.Keyboard) return;
        if (e.kind === vscode.TextEditorSelectionChangeKind.Mouse || e.kind === vscode.TextEditorSelectionChangeKind.Keyboard) clearEditorSyncLock();
        syncEditorCursor(e.textEditor);
    });

    // Throttle rather than debounce: send intermediate positions during a wheel gesture.
    const onVisibleRangeChange = vscode.window.onDidChangeTextEditorVisibleRanges(e => {
        if (!currentPanel || !scrollSyncEnabled || isSyncingEditorFromPreview || isEditing ||
            e.textEditor !== currentEditor || e.textEditor.document !== currentDocument || !e.visibleRanges.length) return;
        // Keyboard navigation can emit a visible-range event shortly after selection.
        if (Date.now() - lastCursorSyncAt < 100) return;
        pendingTopLine = e.visibleRanges[0].start.line;
        if (visibleSyncTimer) return;
        const editor = e.textEditor;
        visibleSyncTimer = setTimeout(() => {
            const line = pendingTopLine;
            cancelVisibleSync();
            if (line === undefined || !currentPanel || !scrollSyncEnabled || isSyncingEditorFromPreview ||
                isEditing || editor !== currentEditor || editor.document !== currentDocument || Date.now() - lastCursorSyncAt < 100) return;
            setActiveScrollSyncSource('editor');
            postSyncMessage(line, 'top');
        }, 32);
    });

    context.subscriptions.push(
        openPreviewCommand,
        smartPasteCommand,
        insertImageFromFileCommand,
        onDocumentChange,
        onEditorChange,
        onSelectionChange,
        onVisibleRangeChange
    );
}

function openPreviewPanel(context: vscode.ExtensionContext, document: vscode.TextDocument) {
    const column = vscode.ViewColumn.Beside;
    cancelVisibleSync();
    clearEditorSyncLock();
    currentDocument = document;
    currentEditor = vscode.window.activeTextEditor;
    const initialLine = currentEditor?.selection.active.line;

    if (currentPanel) {
        currentPanel.webview.options = {
            enableScripts: true,
            localResourceRoots: getWebviewLocalResourceRoots(document)
        };
        currentPanel.reveal(column);
        setActiveScrollSyncSource('editor');
        updatePreview(document, currentPanel, initialLine);
        return;
    }

    currentPanel = vscode.window.createWebviewPanel(
        'mdViewPreview',
        'MD View 预览',
        column,
        {
            enableScripts: true,
            localResourceRoots: getWebviewLocalResourceRoots(document),
            retainContextWhenHidden: true
        }
    );

    currentPanel.onDidDispose(() => {
        currentPanel = undefined;
        previewImageSnapshot = undefined;
        currentDocument = undefined;
        currentEditor = undefined;
        clearEditorSyncLock();
        cancelVisibleSync();
        clearActiveScrollSyncSource();
        isFirstLoad = true;
    }, null, context.subscriptions);

    // 处理 Webview 发来的消息
    const boundPanel = currentPanel;
    boundPanel.webview.onDidReceiveMessage(
        async (message) => {
            const snapshot = previewImageSnapshot;
            if (!currentDocument || currentDocument.isClosed || currentPanel !== boundPanel || !snapshot ||
                snapshot.panel !== boundPanel || snapshot.document !== currentDocument || snapshot.version !== currentDocument.version ||
                !validPreviewMessage(message, currentDocument.lineCount) || message.context !== snapshot.context) return;
            if (message.command === 'scrollToLine') {
                const editor = currentEditor;
                if (editor && currentDocument && editor.document === currentDocument) {
                    const line = message.line;
                    const range = new vscode.Range(line, 0, line, 0);
                    // Explicit preview navigation moves the cursor, even when automatic
                    // scroll sync is off. Keep focus in the preview for reading/copying.
                    cancelVisibleSync();
                    lastCursorSyncAt = Date.now();
                    setActiveScrollSyncSource('editor');
                    lockEditorSyncFromPreview();
                    editor.selection = new vscode.Selection(line, 0, line, 0);
                    editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
                }
            } else if (message.command === 'scrollEditorToLine') {
                // 预览区滚动时同步编辑器位置
                if (!scrollSyncEnabled) {
                    return;
                }
                if (activeScrollSyncSource !== 'preview') {
                    return;
                }
                if (currentEditor && currentDocument && currentEditor.document === currentDocument) {
                    // 设置标志防止循环同步
                    lockEditorSyncFromPreview();
                    
                    const line = message.line;
                    const range = new vscode.Range(line, 0, line, 0);
                    currentEditor.revealRange(range, vscode.TextEditorRevealType.AtTop);
                }
            } else if (message.command === 'insertImageAtCursor' || message.command === 'insertImageFromFileAtCursor') {
                if (currentEditor?.document === currentDocument) {
                    const target = captureEditTarget(currentEditor, snapshot.context);
                    const guard = () => validEditTarget(target);
                    const result = message.command === 'insertImageAtCursor'
                        ? await pasteImageAndGetMarkdown(target.document, guard)
                        : await insertImageFromFileAndGetMarkdown(target.document, guard);
                    if (result) await insertMarkdownAtCursorAndRefreshPreview(target, result.markdown);
                } else {
                    vscode.window.showWarningMessage('请先在编辑器中点击光标位置');
                }
            } else if (message.command === 'formatSelection') {
                if (currentEditor?.document === currentDocument) await applySelectionFormat(captureEditTarget(currentEditor, snapshot.context), message.format);
            } else if (message.command === 'insertNetworkImage') {
                const markdown = markdownImageUrl(message.url);
                if (markdown && currentEditor?.document === currentDocument) await insertMarkdownAtCursorAndRefreshPreview(captureEditTarget(currentEditor, snapshot.context), markdown);
            } else if (message.command === 'resizeImage') {
                const snapshot = previewImageSnapshot, doc = currentDocument, editor = currentEditor;
                const target = snapshot?.targets.get(message.id);
                if (!snapshot || !target || !doc || !editor || editor.document !== doc || snapshot.document !== doc || snapshot.version !== doc.version) {
                    if (doc && currentPanel) updatePreview(doc, currentPanel);
                    return;
                }
                const range = new vscode.Range(target.line, target.start, target.line, target.start + target.source.length);
                const replacement = resizeImageMarkup(target.source, message.width);
                if (doc.getText(range) !== target.source || replacement === undefined) return;
                if (replacement !== target.source) {
                    const applied = await editor.edit(builder => builder.replace(range, replacement));
                    if (!applied && currentPanel && currentDocument === doc) updatePreview(doc, currentPanel);
                }
            } else if (message.command === 'setScrollSync') {
                // 设置滚动同步状态
                scrollSyncEnabled = message.enabled;
                cancelVisibleSync();
                if (scrollSyncEnabled && currentEditor?.document === currentDocument) syncEditorCursor(currentEditor);
            } else if (message.command === 'setScrollSyncSource') {
                if (message.source === 'editor' || message.source === 'preview') {
                    if (message.source === 'preview') cancelVisibleSync();
                    setActiveScrollSyncSource(message.source);
                }
            }
        },
        undefined,
        context.subscriptions
    );

    updatePreview(document, currentPanel, initialLine);
}

function getWebviewLocalResourceRoots(document: vscode.TextDocument): vscode.Uri[] {
    const roots = [vscode.Uri.joinPath(contextExtensionUri, 'media'), ...documentRoots(document)];
    const seen = new Set<string>();
    return roots.filter(uri => {
        const key = uri.toString();
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
}

function documentRoots(document: vscode.TextDocument): vscode.Uri[] {
    if (document.uri.scheme !== 'file') return [];
    const workspace = vscode.workspace.getWorkspaceFolder(document.uri);
    return [vscode.Uri.file(path.dirname(document.uri.fsPath)), ...(workspace?.uri.scheme === 'file' ? [workspace.uri] : [])];
}

function lockEditorSyncFromPreview() {
    isSyncingEditorFromPreview = true;
    if (editorSyncLockTimeout) {
        clearTimeout(editorSyncLockTimeout);
    }
    editorSyncLockTimeout = setTimeout(() => {
        isSyncingEditorFromPreview = false;
        editorSyncLockTimeout = undefined;
    }, 100);
}

function clearEditorSyncLock() {
    if (editorSyncLockTimeout) {
        clearTimeout(editorSyncLockTimeout);
        editorSyncLockTimeout = undefined;
    }
    isSyncingEditorFromPreview = false;
}

function setActiveScrollSyncSource(source: ScrollSyncSource) {
    activeScrollSyncSource = source;
}

function clearActiveScrollSyncSource() {
    activeScrollSyncSource = 'editor';
}

let isFirstLoad = true;

function updatePreview(document: vscode.TextDocument, panel: vscode.WebviewPanel, initialLine?: number) {
    const content = document.getText();
    updatePreviewWithContent(content, document, panel, initialLine);
}

function updatePreviewWithContent(content: string, document: vscode.TextDocument, panel: vscode.WebviewPanel, initialLine?: number) {
    const { html, toc, imageTargets } = parseMarkdown(content, document, panel.webview);
    const context = randomBytes(16).toString('hex');
    previewImageSnapshot = { context, panel, document, version: document.version, targets: imageTargets };
    const cursorLine = currentEditor?.document === document ? currentEditor.selection.active.line : null;
    
    if (isFirstLoad) {
        // 首次加载，设置完整 HTML
        panel.webview.html = getWebviewContent(html, toc, panel.webview, contextExtensionUri, initialLine, scrollSyncEnabled, context);
        isFirstLoad = false;
    } else {
        // 增量更新，只更新内容部分，保持滚动位置
        panel.webview.postMessage({ 
            command: 'updatePreviewContent', 
            html: html,
            toc: toc,
            initialLine,
            cursorLine,
            context
        });
    }
}

interface TocItem {
    level: number;
    text: string;
    line: number;
}

function parseMarkdown(content: string, document: vscode.TextDocument, webview: vscode.Webview): { html: string; toc: TocItem[]; imageTargets: Map<string, ImageEditTarget> } {
    const lines = content.split('\n');
    const toc: TocItem[] = [];
    const imageTargets = new Map<string, ImageEditTarget>();
    let html = '';
    let inCodeBlock = false;
    let codeBlockLanguage = '';
    let codeBlockLines: string[] = [];
    let codeBlockStartLine = 0;
    let inTable = false;
    let tableHtml = '';
    const docDir = document.uri.scheme === 'file' ? path.dirname(document.uri.fsPath) : '';
    const roots = documentRoots(document).map(uri => uri.fsPath);

    for (let i = 0; i < lines.length; i++) {
        let line = lines[i];
        const locateImage = (source: string, start: number) => {
            // Only map exact source bytes; even table/heading offsets must match.
            if (lines[i].slice(start, start + source.length) !== source) return undefined;
            const id = randomBytes(12).toString('hex');
            imageTargets.set(id, { line: i, start, source });
            return id;
        };

        // A fenced block immediately after a table must not be rendered before it.
        if (inTable && line.trim().startsWith('```')) {
            inTable = false;
            html += tableHtml + '</tbody></table>\n';
            tableHtml = '';
        }
        // 检测代码块
        if (line.trim().startsWith('```')) {
            if (!inCodeBlock) {
                inCodeBlock = true;
                codeBlockLanguage = line.trim().slice(3).trim().toLowerCase();
                codeBlockLines = [];
                codeBlockStartLine = i;
            } else {
                inCodeBlock = false;
                const source = codeBlockLines.join('\n');
                if (codeBlockLanguage === 'mermaid') {
                    html += createMermaidBlockHtml(source, codeBlockStartLine, i);
                } else {
                    html += `<pre data-line="${codeBlockStartLine}" data-line-end="${i}"><code class="language-${escapeHtml(codeBlockLanguage)}">${escapeHtml(source)}\n</code></pre>\n`;
                }
            }
            continue;
        }

        if (inCodeBlock) {
            codeBlockLines.push(line);
            continue;
        }

        // 检测表格
        const isTableRow = line.trim().startsWith('|') && line.trim().endsWith('|');
        const isSeparatorRow = /^\|[\s\-:|]+\|$/.test(line.trim());
        
        if (isTableRow) {
            if (!inTable) {
                inTable = true;
                tableHtml = '<table>\n';
            }
            
            if (isSeparatorRow) {
                // 分隔行，跳过但继续表格
                continue;
            }
            
            const trimmed = line.trim();
            let cellOffset = line.indexOf(trimmed) + 1;
            const cells = trimmed.slice(1, -1).split('|').map(rawCell => {
                const text = rawCell.trim();
                const offset = cellOffset + (text ? rawCell.indexOf(text) : 0);
                cellOffset += rawCell.length + 1;
                return { text, offset };
            });
            const isHeader = i + 1 < lines.length && /^\|[\s\-:|]+\|$/.test(lines[i + 1].trim());
            
            if (isHeader) {
                tableHtml += `<thead><tr data-line="${i}" data-line-end="${i + 1}">`;
                cells.forEach(cell => {
                    tableHtml += `<th>${parseInlineMarkdown(cell.text, docDir, webview, roots, locateImage, cell.offset)}</th>`;
                });
                tableHtml += '</tr></thead>\n<tbody>\n';
            } else {
                tableHtml += `<tr data-line="${i}">`;
                cells.forEach(cell => {
                    tableHtml += `<td>${parseInlineMarkdown(cell.text, docDir, webview, roots, locateImage, cell.offset)}</td>`;
                });
                tableHtml += '</tr>\n';
            }
            continue;
        } else if (inTable) {
            // 表格结束
            inTable = false;
            tableHtml += '</tbody></table>\n';
            html += tableHtml;
            tableHtml = '';
        }

        // 解析标题 - 支持 # 后有或无空格，目录只收集1-4级
        const trimmedLine = line.trim();
        const headingMatch = trimmedLine.match(/^(#{1,6})\s*(.+)$/);
        if (headingMatch && !trimmedLine.startsWith('#######')) {
            const level = headingMatch[1].length;
            const text = headingMatch[2].trim();
            if (text) {
                // 目录只显示1-4级标题
                if (level <= 4) {
                    toc.push({ level, text: text.replace(/<\/?(?:red|orange|yellow|green|blue|purple|gray|mark)>/gi, ''), line: i });
                }
                html += `<h${level} id="line-${i}" class="heading" data-line="${i}">${parseInlineMarkdown(text, docDir, webview, roots, locateImage, line.indexOf(trimmedLine) + trimmedLine.indexOf(text, headingMatch[1].length))}</h${level}>\n`;
                continue;
            }
        }

        // 使用内联解析
        line = parseInlineMarkdown(line, docDir, webview, roots, locateImage);

        // 解析无序列表
        if (lines[i].match(/^[-*+]\s+/)) {
            line = `<li data-line="${i}">` + line.replace(/^[-*+]\s+/, '').replace(/^<[^>]+>[-*+]\s+/, '') + '</li>';
        }

        // 解析有序列表
        if (lines[i].match(/^\d+\.\s+/)) {
            line = `<li data-line="${i}">` + line.replace(/^\d+\.\s+/, '').replace(/^<[^>]+>\d+\.\s+/, '') + '</li>';
        }

        // 解析引用
        if (lines[i].startsWith('>')) {
            const quoteContent = line.replace(/^&gt;\s*/, '');
            line = `<blockquote data-line="${i}">` + quoteContent + '</blockquote>';
        }

        // 解析分割线
        if (lines[i].match(/^[-*_]{3,}$/)) {
            line = `<hr data-line="${i}">`;
        }

        // 空行转为段落
        if (lines[i].trim() === '') {
            html += '<br>\n';
        } else if (/^<(?:li|blockquote|hr) data-line=/.test(line)) {
            html += line + '\n';
        } else {
            html += `<p data-line="${i}">${line}</p>\n`;
        }
    }

    // 如果文件以表格结尾
    if (inTable) {
        tableHtml += '</tbody></table>\n';
        html += tableHtml;
    }

    // 未闭合代码块仍按源码展示，避免正在输入时内容消失。
    if (inCodeBlock) {
        const source = codeBlockLines.join('\n');
        html += `<pre data-line="${codeBlockStartLine}" data-line-end="${lines.length - 1}"><code class="language-${escapeHtml(codeBlockLanguage)}">${escapeHtml(source)}</code></pre>\n`;
    }

    return { html, toc, imageTargets };
}

function createMermaidBlockHtml(source: string, line: number, end: number): string {
    return `<div class="mermaid-block mermaid-block-loading" data-line="${line}" data-line-end="${end}">
        <div class="mermaid-block-toolbar">
            <div class="mermaid-mode-switch" aria-label="Mermaid 显示模式">
                <button type="button" class="is-active" data-mermaid-mode="diagram">图表</button>
                <button type="button" data-mermaid-mode="source">源码</button>
            </div>
            <button type="button" class="mermaid-open-button">放大查看</button>
        </div>
        <button type="button" class="mermaid-diagram-preview" title="点击放大查看">
            <span class="mermaid-render-target">正在渲染图表...</span>
        </button>
        <pre class="mermaid-source"><code>${escapeHtml(source.trim())}</code></pre>
    </div>\n`;
}

// 解析内联 Markdown 元素
function parseInlineMarkdown(line: string, docDir: string, webview: vscode.Webview, roots: string[], locateImage?: ImageLocation, baseOffset = 0): string {
    return renderInline(line, ref => {
        const external = safeExternalUrl(ref, true);
        if (external) return external;
        const local = resolveLocalImage(ref, docDir, roots);
        return local ? webview.asWebviewUri(vscode.Uri.file(local)).toString() : undefined;
    }, 0, locateImage, baseOffset);
}

// 生成可折叠的目录 HTML
function generateTocHtml(toc: TocItem[]): string {
    if (toc.length === 0) {
        return '<div class="no-toc">暂无标题</div>';
    }

    let html = '';
    let tocIndex = 0;

    function buildTocTree(parentLevel: number): string {
        let result = '';
        while (tocIndex < toc.length) {
            const item = toc[tocIndex];
            
            if (item.level <= parentLevel) {
                break;
            }
            
            // 检查是否有子项
            const hasChildren = tocIndex + 1 < toc.length && toc[tocIndex + 1].level > item.level;
            const indent = (item.level - 1) * 16;
            
            if (hasChildren) {
                result += `<div class="toc-group" data-level="${item.level}">`;
                result += `<div class="toc-item" style="padding-left: ${indent}px;" data-line="${item.line}">`;
                result += `<span class="toc-toggle">▼</span>`;
                result += `<span class="toc-text">${escapeHtml(item.text)}</span>`;
                result += `</div>`;
                result += `<div class="toc-children">`;
                tocIndex++;
                result += buildTocTree(item.level);
                result += `</div></div>`;
            } else {
                result += `<div class="toc-item" style="padding-left: ${indent}px;" data-line="${item.line}">`;
                result += `<span class="toc-toggle-placeholder"></span>`;
                result += `<span class="toc-text">${escapeHtml(item.text)}</span>`;
                result += `</div>`;
                tocIndex++;
            }
        }
        return result;
    }

    html = buildTocTree(0);
    return html;
}

function getWebviewContent(html: string, toc: TocItem[], webview: vscode.Webview, extensionUri: vscode.Uri, initialLine?: number, syncEnabled = true, initialContext = randomBytes(16).toString('hex')): string {
    const tocHtml = generateTocHtml(toc);
    // 通过 .js 入口加载 mermaid：VS Code 1.70 的 webview 对 .mjs 返回 application/unknown，模块脚本无法执行
    const mermaidUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'mermaid-entry.js'));
    const nonce = randomBytes(24).toString('base64');
    // 将 toc 数据转换为 JSON 传递给 webview
    const tocJson = JSON.stringify(toc).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} https:; font-src ${webview.cspSource}; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none';">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>MD View 预览</title>
    <style>
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
            display: flex;
            height: 100vh;
            overflow: hidden;
            background: var(--vscode-editor-background);
            color: var(--vscode-editor-foreground);
        }
        .sidebar {
            width: 250px;
            min-width: 180px;
            max-width: 400px;
            border-right: 1px solid var(--vscode-panel-border);
            overflow-y: auto;
            padding: 12px;
            background: var(--vscode-sideBar-background);
            flex-shrink: 0;
        }
        .sidebar-title {
            font-weight: bold;
            margin-bottom: 12px;
            padding-bottom: 8px;
            border-bottom: 1px solid var(--vscode-panel-border);
            color: var(--vscode-sideBarTitle-foreground);
            font-size: 14px;
        }
        .toc-group {
            margin-bottom: 0;
        }
        .toc-item {
            padding: 4px 8px 4px 0;
            cursor: pointer;
            border-radius: 4px;
            margin-bottom: 1px;
            font-size: 13px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            color: var(--vscode-foreground);
            display: flex;
            align-items: center;
        }
        .toc-item .toc-text {
            flex: 1;
            overflow: hidden;
            text-overflow: ellipsis;
            cursor: pointer;
        }
        .toc-toggle, .toc-toggle-placeholder {
            width: 16px;
            height: 16px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            font-size: 10px;
            color: var(--vscode-foreground);
            opacity: 0.7;
            flex-shrink: 0;
        }
        .toc-toggle {
            cursor: pointer;
        }
        .toc-toggle:hover {
            opacity: 1;
        }
        .toc-toggle.collapsed {
            transform: rotate(-90deg);
        }
        .toc-children {
            overflow: hidden;
            transition: max-height 0.2s ease-out;
        }
        .toc-children.collapsed {
            max-height: 0 !important;
        }
        .toc-item:hover {
            background: var(--vscode-list-hoverBackground);
        }
        .main-area {
            flex: 1;
            display: flex;
            flex-direction: column;
            overflow: hidden;
        }
        .toolbar {
            padding: 8px 16px;
            border-bottom: 1px solid var(--vscode-panel-border);
            display: flex;
            gap: 6px;
            flex-wrap: wrap;
            align-items: center;
            background: var(--vscode-editor-background);
        }
        .toolbar button {
            padding: 6px 12px;
            border: 1px solid var(--vscode-button-border, var(--vscode-panel-border));
            background: var(--vscode-button-secondaryBackground);
            color: var(--vscode-button-secondaryForeground);
            border-radius: 4px;
            cursor: pointer;
            font-size: 12px;
        }
        .toolbar button:hover {
            background: var(--vscode-button-secondaryHoverBackground);
        }
        .toolbar button.active {
            background: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
        }
        .format-group { display: flex; gap: 3px; align-items: center; }
        .toolbar .format-group button { min-width: 29px; padding: 5px 7px; }
        body { --md-red: #fca5a5; --md-orange: #fdba74; --md-yellow: #fde047; --md-green: #86efac; --md-blue: #93c5fd; --md-purple: #d8b4fe; --md-gray: #cbd5e1; }
        body.vscode-light, body.vscode-high-contrast-light { --md-red: #b91c1c; --md-orange: #c2410c; --md-yellow: #854d0e; --md-green: #15803d; --md-blue: #1d4ed8; --md-purple: #7e22ce; --md-gray: #475569; }
        .md-red { color: var(--md-red); }
        .md-orange { color: var(--md-orange); }
        .md-yellow { color: var(--md-yellow); }
        .md-green { color: var(--md-green); }
        .md-blue { color: var(--md-blue); }
        .md-purple { color: var(--md-purple); }
        .md-gray { color: var(--md-gray); }
        .color-menu summary { white-space: nowrap; }
        .color-menu-items { min-width: 132px !important; }
        .color-menu-items button { display: flex; align-items: center; gap: 8px; }
        .color-swatch { display: inline-block; width: 13px; height: 13px; border-radius: 3px; background: currentColor; border: 1px solid currentColor; }
        .preview-content mark { background: #fef08a; color: #713f12; border-radius: 2px; padding: 0 2px; }
        .image-menu { position: relative; }
        .image-menu summary { padding: 6px 10px; border: 1px solid var(--vscode-panel-border); border-radius: 4px; cursor: pointer; font-size: 12px; }
        .image-menu[open] summary { background: var(--vscode-button-secondaryBackground); }
        .image-menu-items { position: absolute; left: 0; top: calc(100% + 4px); z-index: 20; display: grid; gap: 2px; padding: 4px; min-width: 155px; background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); border: 1px solid var(--vscode-panel-border); border-radius: 6px; box-shadow: 0 4px 14px #0003; }
        .image-menu-items button { text-align: left; white-space: nowrap; }
        .network-image-dialog { position: fixed; inset: 0; z-index: 1200; align-items: center; justify-content: center; background: #0007; padding: 14px; }
        .network-image-dialog:not([hidden]) { display: flex; }
        .network-image-panel { background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); color: var(--vscode-editor-foreground); padding: 18px; border: 1px solid var(--vscode-panel-border); border-radius: 8px; width: min(420px, 100%); max-height: 90vh; overflow: auto; display: grid; gap: 12px; }
        .network-image-panel h3 { font-size: 15px; }
        .network-image-panel input { width: 100%; padding: 8px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 4px; }
        .network-image-actions { display: flex; gap: 8px; justify-content: flex-end; }
        .network-image-actions button { padding: 7px 11px; cursor: pointer; border-radius: 4px; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: 1px solid var(--vscode-panel-border); }
        .network-image-actions button:disabled { opacity: .45; cursor: default; }
        .network-image-actions #networkImageConfirm { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
        #networkImageStatus { font-size: 12px; color: var(--vscode-descriptionForeground); }
        .content-area {
            flex: 1;
            overflow: hidden;
            position: relative;
        }
        .preview-content {
            height: 100%;
            overflow-y: auto;
            padding: 24px;
        }
        .edit-content {
            height: 100%;
            display: none;
        }
        .edit-content.active {
            display: block;
        }
        .preview-content.hidden {
            display: none;
        }
        .editor-textarea {
            width: 100%;
            height: 100%;
            padding: 16px;
            border: none;
            resize: none;
            font-family: 'Consolas', 'Monaco', 'Courier New', monospace;
            font-size: 14px;
            line-height: 1.6;
            background: var(--vscode-editor-background);
            color: var(--vscode-editor-foreground);
            outline: none;
        }
        h1, h2, h3, h4, h5, h6 {
            margin-top: 24px;
            margin-bottom: 16px;
            font-weight: 600;
            line-height: 1.25;
        }
        h1 { font-size: 2em; border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 0.3em; }
        h2 { font-size: 1.5em; border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 0.3em; }
        h3 { font-size: 1.25em; }
        h4 { font-size: 1em; }
        h5 { font-size: 0.875em; }
        h6 { font-size: 0.85em; color: var(--vscode-descriptionForeground); }
        p {
            margin-bottom: 16px;
            line-height: 1.6;
        }
        code {
            background: var(--vscode-textCodeBlock-background);
            padding: 2px 6px;
            border-radius: 3px;
            font-family: 'Consolas', 'Monaco', monospace;
            font-size: 0.9em;
        }
        pre {
            background: var(--vscode-textCodeBlock-background);
            padding: 16px;
            border-radius: 6px;
            overflow-x: auto;
            margin-bottom: 16px;
        }
        pre code {
            background: none;
            padding: 0;
        }
        blockquote {
            border-left: 4px solid var(--vscode-textBlockQuote-border);
            padding-left: 16px;
            color: var(--vscode-textBlockQuote-foreground);
            margin-bottom: 16px;
        }
        img {
            max-width: 100%;
            height: auto;
            border-radius: 4px;
            margin: 8px 0;
            cursor: pointer;
        }
        .image-resizable { display: inline-block; position: relative; max-width: 100%; vertical-align: middle; margin: 8px 0; line-height: 0; }
        .image-resizable img { display: block; margin: 0; max-width: 100%; height: auto; cursor: zoom-in; }
        .image-resizable:hover, .image-resizable:focus-within, .image-resizable.is-resizing { outline: 1px solid var(--vscode-focusBorder, #569cd6); outline-offset: 1px; }
        .image-resize-handle { display: block; position: absolute; right: 0; bottom: 0; width: 20px; height: 20px; padding: 0; border-radius: 4px 0 4px 0; border: 1px solid #ffffffb0; background: #1633bb; color: white; cursor: nwse-resize; touch-action: none; opacity: 0; }
        .image-resize-handle::after { content: ''; display: block; position: absolute; right: 4px; bottom: 4px; width: 8px; height: 8px; border-right: 2px solid white; border-bottom: 2px solid white; }
        .image-resize-label { position: absolute; right: 23px; bottom: 2px; background: #17212f; color: #fff; padding: 4px 6px; border-radius: 4px; font-size: 11px; line-height: 1.1; opacity: 0; pointer-events: none; white-space: nowrap; }
        .image-resizable:hover .image-resize-handle, .image-resizable:hover .image-resize-label, .image-resizable:focus-within .image-resize-handle, .image-resizable:focus-within .image-resize-label, .image-resizable.is-resizing .image-resize-handle, .image-resizable.is-resizing .image-resize-label { opacity: 1; }
        @media (hover: none) { .image-resize-handle, .image-resize-label { opacity: 1; } }
        /* 本地图片未找到时的占位提示（由 webview 脚本替换破图生成） */
        .img-missing {
            display: inline-block;
            padding: 6px 10px;
            border: 1px dashed var(--vscode-editorError-foreground, #f14c4c);
            border-radius: 4px;
            background: var(--vscode-editorError-background, rgba(241, 76, 76, .08));
            color: var(--vscode-descriptionForeground);
            font-size: 12px;
            line-height: 1.4;
            word-break: break-all;
        }
        /* 图片查看大图模态框 */
        .image-modal {
            display: none;
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0, 0, 0, 0.9);
            z-index: 1000;
            justify-content: center;
            align-items: center;
            cursor: zoom-out;
        }
        .image-modal.active {
            display: flex;
        }
        .image-modal img {
            max-width: 95%;
            max-height: 95%;
            object-fit: contain;
            border-radius: 8px;
            cursor: default;
        }
        .image-modal-close {
            position: absolute;
            top: 20px;
            right: 30px;
            font-size: 36px;
            color: white;
            cursor: pointer;
            z-index: 1001;
            opacity: 0.8;
        }
        .image-modal-close:hover {
            opacity: 1;
        }
        body {
            --md-diagram-bg: #17212f; --md-diagram-toolbar: #202c3d; --md-diagram-border: #3b4b60;
            --md-diagram-text: #e2e8f0; --md-diagram-muted: #b7c5d8; --md-diagram-hover: #30425b;
            --md-diagram-active: #8bb4ff; --md-diagram-active-text: #142338;
        }
        body.vscode-light, body.vscode-high-contrast-light {
            --md-diagram-bg: #ffffff; --md-diagram-toolbar: #f5f7fb; --md-diagram-border: #d7e0ed;
            --md-diagram-text: #22324b; --md-diagram-muted: #475569; --md-diagram-hover: #e4ebf7;
            --md-diagram-active: #1633bb; --md-diagram-active-text: #ffffff;
        }
        .mermaid-block {
            margin: 24px 0;
            overflow: hidden;
            border: 1px solid var(--md-diagram-border);
            border-radius: 8px;
            background: var(--md-diagram-bg);
            color: var(--md-diagram-text);
        }
        .mermaid-block-toolbar, .mermaid-viewer-toolbar {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            padding: 8px 12px;
            border-bottom: 1px solid var(--md-diagram-border);
            background: var(--md-diagram-toolbar);
        }
        .mermaid-mode-switch { display: inline-flex; padding: 2px; border: 1px solid var(--md-diagram-border); border-radius: 6px; background: var(--md-diagram-bg); }
        .mermaid-mode-switch button, .mermaid-open-button, .mermaid-viewer-toolbar button {
            padding: 5px 10px;
            border: 1px solid transparent;
            border-radius: 5px;
            background: transparent;
            color: var(--md-diagram-muted);
            font-size: 12px;
            cursor: pointer;
        }
        .mermaid-mode-switch button:hover, .mermaid-open-button:hover, .mermaid-viewer-toolbar button:hover { background: var(--md-diagram-hover); color: var(--md-diagram-text); }
        .mermaid-mode-switch button.is-active { background: var(--md-diagram-active); color: var(--md-diagram-active-text); }
        .mermaid-open-button, .mermaid-viewer-toolbar button { border-color: var(--md-diagram-border); background: var(--md-diagram-bg); }
        .mermaid-diagram-preview { display: block; width: 100%; min-height: 120px; padding: 16px; overflow: auto; border: 0; background: var(--md-diagram-bg); text-align: left; cursor: zoom-in; }
        .mermaid-diagram-preview > span { display: block; min-height: 88px; text-align: center; }
        .mermaid-block-loading .mermaid-diagram-preview > span { display: flex; align-items: center; justify-content: center; }
        .mermaid-diagram-preview svg {
            display: block;
            width: auto;
            max-width: 100%;
            max-height: none;
            height: auto;
            margin: 0 auto;
        }
        .mermaid-block svg .node rect, .mermaid-viewer-content svg .node rect { rx: 5px; ry: 5px; }
        .mermaid-block svg .edgeLabel text, .mermaid-block svg .edgeLabel tspan,
        .mermaid-viewer-content svg .edgeLabel text, .mermaid-viewer-content svg .edgeLabel tspan {
            paint-order: stroke fill; stroke: var(--md-diagram-bg); stroke-width: 5px; stroke-linejoin: round;
        }
        .mermaid-block svg .edgeLabel rect, .mermaid-viewer-content svg .edgeLabel rect { fill: var(--md-diagram-bg); opacity: 1; }
        .mermaid-source {
            display: none;
            max-height: 520px;
            margin: 0;
            border-radius: 0;
            background: var(--vscode-textCodeBlock-background);
            color: var(--vscode-editor-foreground);
        }
        .mermaid-block.show-source .mermaid-diagram-preview { display: none; }
        .mermaid-block.show-source .mermaid-source { display: block; }
        .mermaid-block-error .mermaid-diagram-preview { cursor: default; color: var(--vscode-errorForeground, var(--md-diagram-text)); white-space: pre-wrap; }
        .mermaid-viewer { display: none; position: fixed; inset: 0; z-index: 1100; align-items: center; justify-content: center; padding: 16px; background: rgba(0, 0, 0, .58); }
        .mermaid-viewer.active { display: flex; }
        .mermaid-viewer-dialog { position: fixed; display: flex; width: 1120px; height: 760px; overflow: hidden; flex-direction: column; border-radius: 12px; background: var(--md-diagram-bg); box-shadow: 0 24px 80px rgba(0,0,0,.35); }
        .mermaid-viewer-title strong { display: block; color: var(--md-diagram-text); font-size: 14px; }
        .mermaid-viewer-title span { display: block; color: var(--md-diagram-muted); font-size: 12px; }
        .mermaid-viewer-actions { display: flex; align-items: center; gap: 8px; }
        .mermaid-viewer-scale { min-width: 54px; color: var(--md-diagram-text); text-align: center; font-size: 13px; }
        .mermaid-viewer-canvas { flex: 1; min-height: 0; overflow: hidden; background: var(--md-diagram-toolbar); cursor: grab; touch-action: none; }
        .mermaid-viewer-canvas.is-dragging { cursor: grabbing; }
        .mermaid-viewer-toolbar { cursor: move; user-select: none; }
        .mermaid-viewer-toolbar.is-dragging { cursor: grabbing; }
        /* 查看器窗口拉伸手柄：四边 + 四角 */
        .resize-handle { position: absolute; z-index: 10; touch-action: none; }
        .resize-handle:hover, .resize-handle.is-active { background: rgba(15, 23, 42, .12); }
        .resize-n { top: 0; left: 14px; right: 14px; height: 6px; cursor: ns-resize; }
        .resize-s { bottom: 0; left: 14px; right: 14px; height: 6px; cursor: ns-resize; }
        .resize-e { right: 0; top: 14px; bottom: 14px; width: 6px; cursor: ew-resize; }
        .resize-w { left: 0; top: 14px; bottom: 14px; width: 6px; cursor: ew-resize; }
        .resize-nw { top: 0; left: 0; width: 12px; height: 12px; cursor: nwse-resize; }
        .resize-ne { top: 0; right: 0; width: 12px; height: 12px; cursor: nesw-resize; }
        .resize-sw { bottom: 0; left: 0; width: 12px; height: 12px; cursor: nesw-resize; }
        .resize-se { bottom: 0; right: 0; width: 16px; height: 16px; cursor: nwse-resize; }
        .resize-se::after { content: ''; position: absolute; right: 4px; bottom: 4px; width: 8px; height: 8px; border-right: 2px solid #94a3b8; border-bottom: 2px solid #94a3b8; border-bottom-right-radius: 3px; opacity: .7; }
        .mermaid-viewer-content { display: flex; min-width: 100%; min-height: 100%; align-items: center; justify-content: center; padding: 10px; transform-origin: center; background: var(--md-diagram-bg); }
        .mermaid-viewer-content svg { width: auto; max-width: none; max-height: none; height: auto; }
        a {
            color: var(--vscode-textLink-foreground);
            text-decoration: none;
        }
        a:hover {
            text-decoration: underline;
        }
        li {
            margin-left: 24px;
            margin-bottom: 4px;
        }
        hr {
            border: none;
            border-top: 1px solid var(--vscode-panel-border);
            margin: 24px 0;
        }
        strong {
            font-weight: 600;
        }
        table {
            border-collapse: collapse;
            width: 100%;
            margin: 16px 0;
        }
        th, td {
            border: 1px solid var(--vscode-panel-border);
            padding: 8px 12px;
            text-align: left;
        }
        th {
            background: var(--vscode-editor-selectionBackground);
            font-weight: 600;
        }
        tr:nth-child(even) {
            background: var(--vscode-list-hoverBackground);
        }
        .heading {
            cursor: pointer;
        }
        .heading:hover {
            color: var(--vscode-textLink-foreground);
        }
        /* Cursor location is a preview-only visual cue, independent of text formatting. */
        #preview {
            --md-cursor-bg: rgba(117, 165, 255, .16);
            --md-cursor-edge: #87b4ff;
            --md-cursor-outline: rgba(135, 180, 255, .48);
        }
        body.vscode-light #preview, body.vscode-high-contrast-light #preview {
            --md-cursor-bg: rgba(22, 51, 187, .09);
            --md-cursor-edge: #3155ce;
            --md-cursor-outline: rgba(49, 85, 206, .42);
        }
        body.vscode-high-contrast #preview, body.vscode-high-contrast-light #preview {
            --md-cursor-outline: var(--vscode-focusBorder, #569cd6);
            --md-cursor-edge: var(--vscode-focusBorder, #569cd6);
        }
        #preview .md-cursor-active:not(tr) {
            background-color: var(--md-cursor-bg);
            outline: 1px solid var(--md-cursor-outline);
            box-shadow: -3px 0 0 var(--md-cursor-edge);
            outline-offset: 0;
        }
        #preview tr.md-cursor-active > th, #preview tr.md-cursor-active > td {
            background-color: var(--md-cursor-bg);
            box-shadow: inset 0 1px 0 var(--md-cursor-outline), inset 0 -1px 0 var(--md-cursor-outline);
        }
        #preview tr.md-cursor-active > :first-child {
            box-shadow: inset 3px 0 0 var(--md-cursor-edge), inset 0 1px 0 var(--md-cursor-outline), inset 0 -1px 0 var(--md-cursor-outline);
        }
        /* 滚动同步复选框样式 */
        .sync-checkbox-wrapper {
            display: flex;
            align-items: center;
            gap: 4px;
            font-size: 12px;
            color: var(--vscode-foreground);
            cursor: pointer;
            user-select: none;
        }
        .sync-checkbox-wrapper input[type="checkbox"] {
            width: 14px;
            height: 14px;
            cursor: pointer;
            accent-color: var(--vscode-button-background);
        }
        .no-toc {
            color: var(--vscode-descriptionForeground);
            font-size: 12px;
            padding: 8px;
        }
    </style>
</head>
<body>
    <div class="sidebar">
        <div class="sidebar-title">📑 目录</div>
        <div id="toc-container">
            ${tocHtml || '<div class="no-toc">暂无标题</div>'}
        </div>
    </div>
    <div class="main-area">
        <div class="toolbar">
            <div class="format-group" aria-label="选中文本后设置格式">
                <button type="button" data-format="bold" title="加粗（在编辑器中选中文本）"><strong>B</strong></button>
                <button type="button" data-format="italic" title="斜体"><i>I</i></button>
                <button type="button" data-format="strike" title="删除线"><s>S</s></button>
                <details class="image-menu color-menu" id="colorMenu">
                    <summary title="文字颜色（先选中文本）">文字颜色</summary>
                    <div class="image-menu-items color-menu-items">
                        <button type="button" data-format="red"><span class="color-swatch md-red"></span>红色</button>
                        <button type="button" data-format="orange"><span class="color-swatch md-orange"></span>橙色</button>
                        <button type="button" data-format="yellow"><span class="color-swatch md-yellow"></span>黄色</button>
                        <button type="button" data-format="green"><span class="color-swatch md-green"></span>绿色</button>
                        <button type="button" data-format="blue"><span class="color-swatch md-blue"></span>蓝色</button>
                        <button type="button" data-format="purple"><span class="color-swatch md-purple"></span>紫色</button>
                        <button type="button" data-format="gray"><span class="color-swatch md-gray"></span>灰色</button>
                        <button type="button" data-format="clearColor">恢复默认颜色</button>
                    </div>
                </details>
                <button type="button" data-format="mark" title="高亮">荧光</button>
                <button type="button" data-format="link" title="插入链接">链接</button>
            </div>
            <details class="image-menu" id="imageMenu">
                <summary>插入图片</summary>
                <div class="image-menu-items">
                    <button type="button" id="insertImageBtn">粘贴剪贴板图片</button>
                    <button type="button" id="insertImageFromFileBtn">选择本地图片</button>
                    <button type="button" id="insertNetworkImageBtn">插入网络图片</button>
                </div>
            </details>
            <label class="sync-checkbox-wrapper">
                <input type="checkbox" id="scrollSyncCheckbox" ${syncEnabled ? 'checked' : ''}>
                <span>滚动同步</span>
            </label>
        </div>
        <div class="content-area">
            <div class="preview-content" id="preview">
                ${html}
            </div>
        </div>
    </div>
    <!-- 图片查看大图模态框 -->
    <div class="image-modal" id="imageModal">
        <span class="image-modal-close">&times;</span>
        <img id="modalImage" src="" alt="">
    </div>
    <div class="network-image-dialog" id="networkImageDialog" role="dialog" aria-modal="true" aria-labelledby="networkImageTitle" hidden>
        <div class="network-image-panel">
            <h3 id="networkImageTitle">插入网络图片</h3>
            <label for="networkImageUrl">HTTPS 图片地址</label>
            <input type="url" id="networkImageUrl" placeholder="https://..." autocomplete="off" maxlength="4096">
            <div id="networkImageStatus" role="status">输入 HTTPS 图片地址后直接插入。</div>
            <div class="network-image-actions">
                <button type="button" id="networkImageCancel">取消</button>
                <button type="button" id="networkImageConfirm" disabled>插入</button>
            </div>
        </div>
    </div>
    <div class="mermaid-viewer" id="mermaidViewer">
        <div class="mermaid-viewer-dialog" id="mermaidViewerDialog">
            <div class="mermaid-viewer-toolbar" id="mermaidViewerToolbar">
                <div class="mermaid-viewer-title"><strong>图表预览</strong><span>可缩放、拖移查看细节；拖动边缘调整窗口，双击边缘重置</span></div>
                <div class="mermaid-viewer-actions">
                    <button type="button" id="mermaidZoomOut" aria-label="缩小">−</button>
                    <span class="mermaid-viewer-scale" id="mermaidScaleLabel">100%</span>
                    <button type="button" id="mermaidZoomIn" aria-label="放大">＋</button>
                    <button type="button" id="mermaidReset">重置</button>
                    <button type="button" id="mermaidClose">关闭</button>
                </div>
            </div>
            <div class="mermaid-viewer-canvas" id="mermaidViewerCanvas"><div class="mermaid-viewer-content" id="mermaidViewerContent"></div></div>
            <div class="resize-handle resize-n" data-direction="n"></div>
            <div class="resize-handle resize-e" data-direction="e"></div>
            <div class="resize-handle resize-s" data-direction="s"></div>
            <div class="resize-handle resize-w" data-direction="w"></div>
            <div class="resize-handle resize-nw" data-direction="nw"></div>
            <div class="resize-handle resize-ne" data-direction="ne"></div>
            <div class="resize-handle resize-sw" data-direction="sw"></div>
            <div class="resize-handle resize-se" data-direction="se"></div>
        </div>
    </div>
    <script type="module" nonce="${nonce}">
        import mermaid, { purify } from '${mermaidUri}';
        window.mdViewMermaid = mermaid;
        window.mdViewPurify = purify;
        window.dispatchEvent(new Event('mdview-mermaid-ready'));
    </script>
    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        let previewContext = ${JSON.stringify(initialContext)};
        function postPreviewMessage(message, context = previewContext) {
            vscode.postMessage({ ...message, context });
        }
        let tocData = ${tocJson};
        let scrollSyncEnabled = ${syncEnabled};
        let isSyncingPreviewFromEditor = false;
        let previewSyncUnlockTimer = undefined;
        let requestedAnchor = null;
        let cursorHighlightLine = null;
        let lastEditorSyncedLine = -1;
        let activeScrollSyncSource = 'editor';
        let scrollSyncTimeout;
        let layoutFrame;
        
        const previewDiv = document.getElementById('preview');
        let mermaidRenderSequence = 0;
        let mermaidScale = 1;
        let mermaidOffsetX = 0;
        let mermaidOffsetY = 0;
        let mermaidDragging = false;
        let mermaidPointerId = -1;
        let mermaidDragStartX = 0;
        let mermaidDragStartY = 0;
        let mermaidDragOriginX = 0;
        let mermaidDragOriginY = 0;
        const mermaidViewer = document.getElementById('mermaidViewer');
        const mermaidViewerCanvas = document.getElementById('mermaidViewerCanvas');
        const mermaidViewerContent = document.getElementById('mermaidViewerContent');
        const mermaidScaleLabel = document.getElementById('mermaidScaleLabel');
        const mermaidViewerDialog = document.getElementById('mermaidViewerDialog');
        const mermaidViewerToolbar = document.getElementById('mermaidViewerToolbar');
        const MERMAID_VIEWER_MIN_WIDTH = 480;
        const MERMAID_VIEWER_MIN_HEIGHT = 320;
        const MERMAID_VIEWER_MARGIN = 16;
        const MERMAID_VIEWER_DEFAULT_WIDTH = 1120;
        const MERMAID_VIEWER_DEFAULT_HEIGHT = 760;
        // 查看器内容区内边距（与 .mermaid-viewer-content 的 padding 保持一致）
        const MERMAID_VIEWER_CONTENT_PADDING = 10;
        // 会话内记忆查看器尺寸（双击拉伸手柄可重置为默认尺寸并居中）
        let mermaidViewerSize = null;
        let viewerResizeState = null;
        let viewerDragState = null;

        function clampMermaidScale(value) {
            return Math.min(4, Math.max(0.3, value));
        }

        function updateMermaidViewerTransform() {
            mermaidViewerContent.style.transform = 'translate(' + mermaidOffsetX + 'px, ' + mermaidOffsetY + 'px) scale(' + mermaidScale + ')';
            mermaidScaleLabel.textContent = Math.round(mermaidScale * 100) + '%';
        }

        function resetMermaidViewer() {
            mermaidScale = 1;
            mermaidOffsetX = 0;
            mermaidOffsetY = 0;
            updateMermaidViewerTransform();
        }

        function zoomMermaidViewer(delta) {
            mermaidScale = clampMermaidScale(Number((mermaidScale + delta).toFixed(2)));
            updateMermaidViewerTransform();
        }

        function openMermaidViewer(svg) {
            if (!svg) return;
            mermaidViewerContent.innerHTML = svg;
            stabilizeSvgSizing(mermaidViewerContent.querySelector('svg'), false);
            resetMermaidViewer();
            // 先显示再布局：默认尺寸需测量工具栏高度与图表自然尺寸
            mermaidViewer.classList.add('active');
            layoutMermaidViewerDialog(false);
        }

        function closeMermaidViewer() {
            mermaidViewer.classList.remove('active');
            mermaidViewerCanvas.classList.remove('is-dragging');
            mermaidViewerToolbar.classList.remove('is-dragging');
            mermaidViewerDialog.querySelectorAll('.resize-handle.is-active').forEach(handle => handle.classList.remove('is-active'));
            mermaidDragging = false;
            mermaidPointerId = -1;
            viewerResizeState = null;
            viewerDragState = null;
        }

        // 旧版 Chromium（VS Code 1.70 的 Chromium 100）对通过 innerHTML 插入的 svg 存在布局缓存问题，在 flex 容器内可能计算为 0 尺寸：
        // 渲染后按自然宽度写入内联尺寸并重设 width 属性触发重新布局；applyMaxWidth 为 false 时保留原有 max-width（查看器需要自然尺寸）
        function stabilizeSvgSizing(svg, applyMaxWidth) {
            if (!svg) return;
            // Measure actual visible ELK elements in SVG coordinates, not phantom group origins.
            // Keep the generated viewBox for other diagram types and provide padding for markers.
            const elements = Array.from(svg.querySelectorAll('g.nodes > *, g.edges > *, g.edgeLabels > *, g.subgraphs > *'));
            if (svg.querySelector('g.nodes > .node') && elements.length) {
                try {
                    const transform = svg.getScreenCTM().inverse();
                    const points = [];
                    elements.forEach(el => {
                        const rect = el.getBoundingClientRect();
                        if ((rect.width || rect.height) && getComputedStyle(el).visibility !== 'hidden') {
                            points.push(new DOMPoint(rect.left, rect.top).matrixTransform(transform));
                            points.push(new DOMPoint(rect.right, rect.bottom).matrixTransform(transform));
                        }
                    });
                    if (points.length) {
                        const left = Math.min(...points.map(p => p.x)) - 18;
                        const top = Math.min(...points.map(p => p.y)) - 18;
                        const right = Math.max(...points.map(p => p.x)) + 18;
                        const bottom = Math.max(...points.map(p => p.y)) + 18;
                        if ([left,top,right,bottom].every(Number.isFinite) && right > left && bottom > top) svg.setAttribute('viewBox', [left, top, right-left, bottom-top].join(' '));
                    }
                } catch { /* Keep original viewBox on older browser engines. */ }
            }
            const box = svg.viewBox && svg.viewBox.baseVal;
            const naturalWidth = (box && box.width) || parseFloat(svg.style.maxWidth) || 0;
            if (naturalWidth > 0) {
                if (applyMaxWidth) {
                    svg.style.maxWidth = '100%';
                }
                svg.style.width = Math.round(naturalWidth) + 'px';
            }
            svg.setAttribute('width', '100%');
        }

        // 判断图表源码是否为时序图（跳过 %%{init}%% 指令行与 %% 注释行）
        function isSequenceDiagramText(source) {
            const lines = source.split('\\n');
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line || line.startsWith('%%')) {
                    continue;
                }
                return line.startsWith('sequenceDiagram');
            }
            return false;
        }

        function initializeMermaidBlocks() {
            const mermaid = window.mdViewMermaid;
            if (!mermaid) return;
            const isLight = isLightTheme();
            const palette = isLight
                ? { bg: '#ffffff', text: '#22324b', muted: '#475569', fill: '#eaf0ff', border: '#8da2d9', line: '#526988', secondary: '#edf5f1', tertiary: '#f7f4e8', note: '#fff3d6', noteText: '#714a15' }
                : { bg: '#17212f', text: '#e4edf9', muted: '#c9d6e7', fill: '#2c405e', border: '#6e91c6', line: '#a8bddb', secondary: '#283d35', tertiary: '#3c394b', note: '#514326', noteText: '#ffdf9b' };
            const mermaidConfig = {
                startOnLoad: false, securityLevel: 'strict',
                secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'suppressErrorRendering', 'htmlLabels'],
                htmlLabels: false, maxTextSize: 50000, maxEdges: 500, suppressErrorRendering: true,
                theme: 'base',
                themeVariables: {
                    darkMode: !isLight, background: palette.bg, mainBkg: palette.fill,
                    primaryColor: palette.fill, primaryTextColor: palette.text, primaryBorderColor: palette.border,
                    secondaryColor: palette.secondary, secondaryTextColor: palette.text,
                    tertiaryColor: palette.tertiary, tertiaryTextColor: palette.text,
                    textColor: palette.text, lineColor: palette.line, defaultLinkColor: palette.line,
                    edgeLabelBackground: palette.bg, clusterBkg: palette.bg, clusterBorder: palette.border,
                    actorBkg: palette.fill, actorBorder: palette.border, actorTextColor: palette.text,
                    actorLineColor: palette.line, signalColor: palette.line, signalTextColor: palette.text,
                    labelBoxBkgColor: palette.fill, labelBoxBorderColor: palette.border, labelTextColor: palette.text,
                    loopTextColor: palette.text, noteBkgColor: palette.note, noteTextColor: palette.noteText,
                    noteBorderColor: palette.border, activationBkgColor: palette.secondary,
                    activationBorderColor: palette.border, fontSize: '15px',
                    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
                },
                sequence: { diagramMarginX: 16, diagramMarginY: 10, actorMargin: 40, messageMargin: 28 },
                flowchart: { defaultRenderer: 'elk', htmlLabels: false, curve: 'linear', diagramPadding: 12, nodeSpacing: 40, rankSpacing: 55, wrappingWidth: 180 }
            };
            for (let level = 0; level < 5; level++) {
                mermaidConfig.themeVariables['surface' + level] = palette.bg;
                mermaidConfig.themeVariables['surfacePeer' + level] = palette.border;
            }
            mermaid.initialize(mermaidConfig);

            previewDiv.querySelectorAll('.mermaid-block:not([data-mermaid-ready])').forEach(async block => {
                block.setAttribute('data-mermaid-ready', 'true');
                const sourceElement = block.querySelector('.mermaid-source code');
                const target = block.querySelector('.mermaid-render-target');
                const preview = block.querySelector('.mermaid-diagram-preview');
                const source = sourceElement ? sourceElement.textContent.trim() : '';
                // 时序图默认贴合卡片宽度并取消高度上限（其余图表保持原有尺寸策略）
                if (isSequenceDiagramText(source)) {
                    block.classList.add('mermaid-block-sequence');
                }
                let svg = '';
                try {
                    if (source.includes('%%{') || source.trimStart().startsWith('---')) throw new Error('为安全起见，预览不支持 Mermaid 自定义配置指令');
                    const result = await mermaid.render('mdview-mermaid-' + Date.now() + '-' + mermaidRenderSequence++, source);
                    svg = window.mdViewPurify.sanitize(result.svg, {
                        USE_PROFILES: { svg: true, svgFilters: true, html: true },
                        FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'image', 'img', 'a', 'foreignObject'],
                    });
                    if (!svg.includes('<svg')) throw new Error('Mermaid SVG sanitization failed');
                    target.innerHTML = svg;
                    stabilizeSvgSizing(target.querySelector('svg'), true);
                    block.classList.remove('mermaid-block-loading', 'mermaid-block-error');
                } catch (error) {
                    block.classList.remove('mermaid-block-loading');
                    block.classList.add('mermaid-block-error');
                    target.textContent = (error && error.message) ? error.message : 'Mermaid 图表渲染失败';
                }

                block.querySelectorAll('[data-mermaid-mode]').forEach(button => {
                    button.addEventListener('click', () => {
                        const showSource = button.getAttribute('data-mermaid-mode') === 'source';
                        block.classList.toggle('show-source', showSource);
                        block.querySelectorAll('[data-mermaid-mode]').forEach(item => item.classList.toggle('is-active', item === button));
                    });
                });
                const open = () => { if (svg) openMermaidViewer(svg); };
                preview.addEventListener('click', open);
                block.querySelector('.mermaid-open-button').addEventListener('click', open);
            });
        }

        function isLightTheme() {
            return document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light');
        }
        let activeMermaidTheme = isLightTheme();
        new MutationObserver(() => {
            const next = isLightTheme();
            if (next === activeMermaidTheme) return;
            activeMermaidTheme = next;
            closeMermaidViewer();
            previewDiv.querySelectorAll('.mermaid-block').forEach(block => {
                const copy = block.cloneNode(true);
                copy.removeAttribute('data-mermaid-ready');
                copy.classList.remove('mermaid-block-error');
                copy.classList.add('mermaid-block-loading');
                copy.querySelector('.mermaid-render-target').textContent = '正在渲染图表...';
                block.replaceWith(copy);
            });
            initializeMermaidBlocks();
            observePreviewLayout();
        }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
        window.addEventListener('mdview-mermaid-ready', initializeMermaidBlocks);
        document.getElementById('mermaidZoomOut').addEventListener('click', () => zoomMermaidViewer(-0.2));
        document.getElementById('mermaidZoomIn').addEventListener('click', () => zoomMermaidViewer(0.2));
        document.getElementById('mermaidReset').addEventListener('click', resetMermaidViewer);
        document.getElementById('mermaidClose').addEventListener('click', closeMermaidViewer);
        mermaidViewer.addEventListener('click', event => { if (event.target === mermaidViewer) closeMermaidViewer(); });
        mermaidViewerCanvas.addEventListener('wheel', event => {
            event.preventDefault();
            zoomMermaidViewer(event.deltaY > 0 ? -0.12 : 0.12);
        }, { passive: false });
        mermaidViewerCanvas.addEventListener('pointerdown', event => {
            mermaidViewerCanvas.setPointerCapture(event.pointerId);
            mermaidDragging = true;
            mermaidPointerId = event.pointerId;
            mermaidDragStartX = event.clientX;
            mermaidDragStartY = event.clientY;
            mermaidDragOriginX = mermaidOffsetX;
            mermaidDragOriginY = mermaidOffsetY;
            mermaidViewerCanvas.classList.add('is-dragging');
        });
        mermaidViewerCanvas.addEventListener('pointermove', event => {
            if (!mermaidDragging || event.pointerId !== mermaidPointerId) return;
            mermaidOffsetX = mermaidDragOriginX + event.clientX - mermaidDragStartX;
            mermaidOffsetY = mermaidDragOriginY + event.clientY - mermaidDragStartY;
            updateMermaidViewerTransform();
        });
        function endMermaidDrag(event) {
            if (event.pointerId !== mermaidPointerId) return;
            mermaidDragging = false;
            mermaidPointerId = -1;
            mermaidViewerCanvas.classList.remove('is-dragging');
        }
        mermaidViewerCanvas.addEventListener('pointerup', endMermaidDrag);
        mermaidViewerCanvas.addEventListener('pointercancel', endMermaidDrag);

        // 查看器窗口：8 向边缘拉伸、标题栏拖动、会话内尺寸记忆、双击手柄重置
        function clampNumber(value, min, max) {
            return Math.min(max, Math.max(min, value));
        }

        function getMermaidViewerMaxSize() {
            return {
                width: Math.max(1, window.innerWidth - MERMAID_VIEWER_MARGIN * 2),
                height: Math.max(1, window.innerHeight - MERMAID_VIEWER_MARGIN * 2)
            };
        }

        function applyMermaidViewerRect(left, top, width, height) {
            mermaidViewerDialog.style.left = Math.round(left) + 'px';
            mermaidViewerDialog.style.top = Math.round(top) + 'px';
            mermaidViewerDialog.style.width = Math.round(width) + 'px';
            mermaidViewerDialog.style.height = Math.round(height) + 'px';
        }

        // 布局查看器窗口：useDefaultSize 为 true 时忽略记忆尺寸并居中
        function layoutMermaidViewerDialog(useDefaultSize) {
            const maxSize = getMermaidViewerMaxSize();
            const useDefault = useDefaultSize || !mermaidViewerSize;
            const defaultSize = useDefault ? getDefaultMermaidViewerSize(maxSize) : null;
            const width = useDefault ? defaultSize.width : Math.min(maxSize.width, mermaidViewerSize.width);
            const height = useDefault ? defaultSize.height : Math.min(maxSize.height, mermaidViewerSize.height);
            applyMermaidViewerRect((window.innerWidth - width) / 2, (window.innerHeight - height) / 2, width, height);
        }

        // 默认尺寸贴合图表自然尺寸（内容区内边距×2 + 工具栏高度），并限制在可视范围内
        function getDefaultMermaidViewerSize(maxSize) {
            const svg = mermaidViewerContent.querySelector('svg');
            const box = svg && svg.viewBox && svg.viewBox.baseVal;
            if (!box || !box.width || !box.height) {
                return {
                    width: Math.min(MERMAID_VIEWER_DEFAULT_WIDTH, maxSize.width),
                    height: Math.min(MERMAID_VIEWER_DEFAULT_HEIGHT, maxSize.height)
                };
            }
            const width = clampNumber(box.width + MERMAID_VIEWER_CONTENT_PADDING * 2, MERMAID_VIEWER_MIN_WIDTH, maxSize.width);
            // 工具栏在窄窗口下会折行：先按目标宽度设置再测量实际高度，保证窗口高度贴合内容
            mermaidViewerDialog.style.width = Math.round(width) + 'px';
            const toolbarHeight = mermaidViewerToolbar.offsetHeight || 56;
            return {
                width: width,
                height: clampNumber(box.height + MERMAID_VIEWER_CONTENT_PADDING * 2 + toolbarHeight, MERMAID_VIEWER_MIN_HEIGHT, maxSize.height)
            };
        }

        function resetMermaidViewerSize() {
            mermaidViewerSize = null;
            layoutMermaidViewerDialog(true);
        }

        function beginViewerResize(event, direction) {
            event.preventDefault();
            const rect = mermaidViewerDialog.getBoundingClientRect();
            viewerResizeState = {
                direction: direction,
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height
            };
            event.currentTarget.setPointerCapture(event.pointerId);
            event.currentTarget.classList.add('is-active');
        }

        function moveViewerResize(event) {
            const state = viewerResizeState;
            if (!state || event.pointerId !== state.pointerId) return;
            const maxSize = getMermaidViewerMaxSize();
            const dx = event.clientX - state.startX;
            const dy = event.clientY - state.startY;
            let left = state.left;
            let top = state.top;
            let width = state.width;
            let height = state.height;
            if (state.direction.indexOf('e') !== -1) {
                // 右边缘不得超出视口右边距
                width = clampNumber(state.width + dx, MERMAID_VIEWER_MIN_WIDTH, Math.min(maxSize.width, window.innerWidth - MERMAID_VIEWER_MARGIN - state.left));
            }
            if (state.direction.indexOf('s') !== -1) {
                height = clampNumber(state.height + dy, MERMAID_VIEWER_MIN_HEIGHT, Math.min(maxSize.height, window.innerHeight - MERMAID_VIEWER_MARGIN - state.top));
            }
            if (state.direction.indexOf('w') !== -1) {
                // 左边缘不得超出视口左边距
                width = clampNumber(state.width - dx, MERMAID_VIEWER_MIN_WIDTH, Math.min(maxSize.width, state.width + state.left - MERMAID_VIEWER_MARGIN));
                left = state.left + (state.width - width);
            }
            if (state.direction.indexOf('n') !== -1) {
                height = clampNumber(state.height - dy, MERMAID_VIEWER_MIN_HEIGHT, Math.min(maxSize.height, state.height + state.top - MERMAID_VIEWER_MARGIN));
                top = state.top + (state.height - height);
            }
            applyMermaidViewerRect(left, top, width, height);
        }

        function endViewerResize(event) {
            const state = viewerResizeState;
            if (!state || event.pointerId !== state.pointerId) return;
            viewerResizeState = null;
            event.currentTarget.classList.remove('is-active');
            const rect = mermaidViewerDialog.getBoundingClientRect();
            mermaidViewerSize = { width: Math.round(rect.width), height: Math.round(rect.height) };
        }

        mermaidViewerDialog.querySelectorAll('.resize-handle').forEach(handle => {
            const direction = handle.getAttribute('data-direction');
            handle.addEventListener('pointerdown', event => beginViewerResize(event, direction));
            handle.addEventListener('pointermove', moveViewerResize);
            handle.addEventListener('pointerup', endViewerResize);
            handle.addEventListener('pointercancel', endViewerResize);
            handle.addEventListener('dblclick', event => {
                event.stopPropagation();
                resetMermaidViewerSize();
            });
        });

        // 标题栏拖动移动窗口（按钮区域除外）
        mermaidViewerToolbar.addEventListener('pointerdown', event => {
            if (event.target.closest('button')) return;
            const rect = mermaidViewerDialog.getBoundingClientRect();
            viewerDragState = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height
            };
            mermaidViewerToolbar.setPointerCapture(event.pointerId);
            mermaidViewerToolbar.classList.add('is-dragging');
        });
        mermaidViewerToolbar.addEventListener('pointermove', event => {
            const state = viewerDragState;
            if (!state || event.pointerId !== state.pointerId) return;
            const left = clampNumber(state.left + (event.clientX - state.startX), MERMAID_VIEWER_MARGIN, Math.max(MERMAID_VIEWER_MARGIN, window.innerWidth - state.width - MERMAID_VIEWER_MARGIN));
            const top = clampNumber(state.top + (event.clientY - state.startY), MERMAID_VIEWER_MARGIN, Math.max(MERMAID_VIEWER_MARGIN, window.innerHeight - state.height - MERMAID_VIEWER_MARGIN));
            applyMermaidViewerRect(left, top, state.width, state.height);
        });
        function endViewerDrag(event) {
            if (!viewerDragState || event.pointerId !== viewerDragState.pointerId) return;
            viewerDragState = null;
            mermaidViewerToolbar.classList.remove('is-dragging');
        }
        mermaidViewerToolbar.addEventListener('pointerup', endViewerDrag);
        mermaidViewerToolbar.addEventListener('pointercancel', endViewerDrag);

        // 视口尺寸变化时把查看器窗口限制回可视范围
        window.addEventListener('resize', () => {
            if (!mermaidViewer.classList.contains('active')) return;
            const rect = mermaidViewerDialog.getBoundingClientRect();
            const maxSize = getMermaidViewerMaxSize();
            const width = Math.min(rect.width, maxSize.width);
            const height = Math.min(rect.height, maxSize.height);
            applyMermaidViewerRect(
                clampNumber(rect.left, MERMAID_VIEWER_MARGIN, Math.max(MERMAID_VIEWER_MARGIN, window.innerWidth - width - MERMAID_VIEWER_MARGIN)),
                clampNumber(rect.top, MERMAID_VIEWER_MARGIN, Math.max(MERMAID_VIEWER_MARGIN, window.innerHeight - height - MERMAID_VIEWER_MARGIN)),
                width,
                height
            );
        });

        function lockPreviewSyncFromEditor() {
            isSyncingPreviewFromEditor = true;
            clearTimeout(scrollSyncTimeout);
            scrollSyncTimeout = undefined;
            clearTimeout(previewSyncUnlockTimer);
            previewSyncUnlockTimer = setTimeout(() => { isSyncingPreviewFromEditor = false; }, 60);
        }

        function setScrollSyncSource(source) {
            if (source !== 'editor' && source !== 'preview') return;
            if (activeScrollSyncSource === source) return;
            activeScrollSyncSource = source;
            lastEditorSyncedLine = -1;
            postPreviewMessage({ command: 'setScrollSyncSource', source: source });
        }

        function beginPreviewInteraction() {
            requestedAnchor = null;
            isSyncingPreviewFromEditor = false;
            clearTimeout(previewSyncUnlockTimer);
            setScrollSyncSource('preview');
        }

        function toggleScrollSync(enabled) {
            scrollSyncEnabled = enabled;
            requestedAnchor = null;
            clearTimeout(scrollSyncTimeout);
            scrollSyncTimeout = undefined;
            postPreviewMessage({ command: 'setScrollSync', enabled: enabled });
        }

        // 目录折叠功能
        function toggleToc(event, toggleEl) {
            event.stopPropagation();
            const group = toggleEl.closest('.toc-group');
            const children = group.querySelector('.toc-children');
            
            if (toggleEl.classList.contains('collapsed')) {
                toggleEl.classList.remove('collapsed');
                toggleEl.textContent = '▼';
                children.classList.remove('collapsed');
                children.style.maxHeight = children.scrollHeight + 'px';
            } else {
                toggleEl.classList.add('collapsed');
                toggleEl.textContent = '▶';
                children.classList.add('collapsed');
            }
        }

        // 初始化目录高度
        function initTocHeights() {
            document.querySelectorAll('.toc-children').forEach(el => {
                el.style.maxHeight = el.scrollHeight + 'px';
            });
        }
        initTocHeights();
        document.getElementById('toc-container').addEventListener('click', event => {
            const toggle = event.target.closest('.toc-toggle');
            if (toggle) return toggleToc(event, toggle);
            const item = event.target.closest('.toc-item');
            if (item) scrollToLine(Number(item.dataset.line));
        });
        const imageMenu = document.getElementById('imageMenu');
        const colorMenu = document.getElementById('colorMenu');
        document.querySelectorAll('[data-format]').forEach(button => button.addEventListener('click', () => {
            colorMenu.open = false;
            postPreviewMessage({ command: 'formatSelection', format: button.dataset.format });
        }));
        document.getElementById('insertImageBtn').addEventListener('click', () => { imageMenu.open = false; insertImage(); });
        document.getElementById('insertImageFromFileBtn').addEventListener('click', () => { imageMenu.open = false; insertImageFromFile(); });
        document.addEventListener('click', event => {
            if (!imageMenu.contains(event.target)) imageMenu.open = false;
            if (!colorMenu.contains(event.target)) colorMenu.open = false;
        });
        colorMenu.addEventListener('keydown', event => { if (event.key === 'Escape') colorMenu.open = false; });
        const networkDialog = document.getElementById('networkImageDialog');
        const networkInput = document.getElementById('networkImageUrl');
        const networkStatus = document.getElementById('networkImageStatus');
        const networkConfirm = document.getElementById('networkImageConfirm');
        let networkContext = null;
        function getNetworkUrl() {
            try {
                const value = networkInput.value.trim();
                if (value.length > 4096 || Array.from(value).some(ch => ch.charCodeAt(0) <= 32 || ch.charCodeAt(0) === 127 || ch.charCodeAt(0) === 92)) return '';
                const url = new URL(value);
                return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
            } catch { return ''; }
        }
        function resetNetworkDialog() {
            networkConfirm.disabled = true;
            networkStatus.textContent = '输入 HTTPS 图片地址后直接插入。';
        }
        function closeNetworkDialog() { networkDialog.hidden = true; networkContext = null; resetNetworkDialog(); }
        function insertNetworkImage() {
            const url = getNetworkUrl();
            if (!url) { networkStatus.textContent = '请输入有效的 HTTPS 图片地址。'; return; }
            if (networkContext === previewContext) postPreviewMessage({ command: 'insertNetworkImage', url }, networkContext);
            closeNetworkDialog();
        }
        document.getElementById('insertNetworkImageBtn').addEventListener('click', () => {
            imageMenu.open = false; networkInput.value = ''; resetNetworkDialog(); networkContext = previewContext; networkDialog.hidden = false; networkInput.focus();
        });
        networkInput.addEventListener('input', () => {
            networkConfirm.disabled = !getNetworkUrl();
            networkStatus.textContent = networkConfirm.disabled && networkInput.value.trim() ? '请输入有效的 HTTPS 图片地址。' : '输入 HTTPS 图片地址后直接插入。';
        });
        document.getElementById('networkImageCancel').addEventListener('click', closeNetworkDialog);
        networkDialog.addEventListener('click', event => { if (event.target === networkDialog) closeNetworkDialog(); });
        networkDialog.addEventListener('keydown', event => {
            if (event.key === 'Escape') { event.stopPropagation(); closeNetworkDialog(); }
            if (event.key === 'Enter' && event.target === networkInput) { event.preventDefault(); if (getNetworkUrl()) insertNetworkImage(); }
        });
        networkConfirm.addEventListener('click', insertNetworkImage);
        document.getElementById('scrollSyncCheckbox').addEventListener('change', event => toggleScrollSync(event.target.checked));
        document.getElementById('imageModal').addEventListener('click', closeImageModal);

        function insertImage() {
            postPreviewMessage({ command: 'insertImageAtCursor' });
        }

        function insertImageFromFile() {
            postPreviewMessage({ command: 'insertImageFromFileAtCursor' });
        }

        // 图片查看大图功能
        function openImageModal(src) {
            const modal = document.getElementById('imageModal');
            const modalImg = document.getElementById('modalImage');
            modalImg.src = src;
            modal.classList.add('active');
        }

        function closeImageModal(event) {
            // 如果点击的是图片本身，不关闭
            if (event.target.id === 'modalImage') {
                return;
            }
            const modal = document.getElementById('imageModal');
            modal.classList.remove('active');
        }

        // 为预览区图片添加点击事件，并把加载失败的图片替换为带路径的占位提示
        function markMissingImage(img) {
            if (img.getAttribute('data-missing-marked')) return;
            img.setAttribute('data-missing-marked', '1');
            const placeholder = document.createElement('span');
            placeholder.className = 'img-missing';
            placeholder.textContent = '图片未找到: ' + (img.getAttribute('data-missing-src') || img.getAttribute('src') || '');
            placeholder.title = '请确认图片路径相对于当前 Markdown 文件所在目录（未保存的文件无法引用本地图片）';
            img.replaceWith(placeholder);
        }
        function initImageClickHandlers() {
            previewDiv.querySelectorAll('img[data-image-id]').forEach(img => {
                if (img.closest('.image-resizable')) return;
                const id = img.dataset.imageId;
                const wrap = document.createElement('span');
                wrap.className = 'image-resizable';
                img.replaceWith(wrap);
                wrap.appendChild(img);
                const handle = document.createElement('button');
                handle.type = 'button'; handle.className = 'image-resize-handle';
                handle.title = '拖动调整宽度；双击恢复原始尺寸；方向键微调';
                handle.setAttribute('aria-label', '调整图片宽度');
                const label = document.createElement('span');
                label.className = 'image-resize-label';
                wrap.append(handle, label);
                img.draggable = false;
                const updateLabel = () => { label.textContent = Math.round(img.getBoundingClientRect().width) + ' px'; };
                const missing = () => { markMissingImage(img); handle.remove(); label.remove(); wrap.classList.remove('image-resizable'); };
                img.addEventListener('load', updateLabel);
                img.addEventListener('error', missing);
                if (img.complete && img.naturalWidth === 0) { missing(); return; }
                img.addEventListener('click', event => { event.preventDefault(); openImageModal(img.src); });
                wrap.addEventListener('pointerenter', updateLabel);
                handle.addEventListener('focus', updateLabel);
                let drag = null;
                const boundWidth = value => {
                    const parent = wrap.parentElement;
                    const available = parent && parent.clientWidth > 0 ? parent.clientWidth : previewDiv.clientWidth - 48;
                    return Math.round(Math.max(32, Math.min(4096, Math.max(32, available), value)));
                };
                const showWidth = width => { wrap.style.width = width + 'px'; img.style.width = '100%'; label.textContent = width + ' px'; };
                const commitWidth = width => {
                    if (img.isConnected) postPreviewMessage({ command: 'resizeImage', id, width });
                };
                handle.addEventListener('pointerdown', event => {
                    if (event.button !== 0 || !img.naturalWidth) return;
                    event.preventDefault(); event.stopPropagation();
                    drag = { startX: event.clientX, startWidth: img.getBoundingClientRect().width, width: null, previousWrap: wrap.style.width, previousImg: img.style.width };
                    wrap.classList.add('is-resizing');
                    handle.setPointerCapture(event.pointerId);
                    updateLabel();
                });
                handle.addEventListener('pointermove', event => {
                    if (!drag) return;
                    event.preventDefault(); event.stopPropagation();
                    const delta = event.clientX - drag.startX;
                    if (Math.abs(delta) < 2 && drag.width === null) return;
                    drag.width = boundWidth(drag.startWidth + delta);
                    showWidth(drag.width);
                });
                handle.addEventListener('pointerup', event => {
                    if (!drag) return;
                    event.preventDefault(); event.stopPropagation();
                    const last = drag; drag = null; wrap.classList.remove('is-resizing');
                    if (last.width !== null) commitWidth(last.width);
                });
                handle.addEventListener('pointercancel', () => {
                    if (!drag) return;
                    wrap.style.width = drag.previousWrap; img.style.width = drag.previousImg;
                    drag = null; wrap.classList.remove('is-resizing'); updateLabel();
                });
                handle.addEventListener('dblclick', event => { event.preventDefault(); event.stopPropagation(); commitWidth(null); });
                handle.addEventListener('keydown', event => {
                    if (event.key === 'Home') { event.preventDefault(); commitWidth(null); }
                    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                        event.preventDefault(); const width = boundWidth(img.getBoundingClientRect().width + (event.key === 'ArrowLeft' ? -16 : 16));
                        showWidth(width); commitWidth(width);
                    }
                });
                updateLabel();
            });
            // Backward-compatible handling for any safe image without a source mapping.
            previewDiv.querySelectorAll('img:not([data-image-id])').forEach(img => {
                img.addEventListener('error', () => markMissingImage(img));
                if (img.complete && img.naturalWidth === 0) { markMissingImage(img); return; }
                img.onclick = event => { event.preventDefault(); openImageModal(img.src); };
            });
        }
        initImageClickHandlers();
        initializeMermaidBlocks();

        // 按ESC键关闭模态框
        document.addEventListener('keydown', function(e) {
            if (e.key === 'Escape') {
                closeImageModal(e);
                closeMermaidViewer();
            }
        });

        function navigateToSource(line, revealPreview = false) {
            if (!Number.isInteger(line) || line < 0) return;
            requestedAnchor = null;
            setScrollSyncSource('editor');
            lockPreviewSyncFromEditor();
            // A click within an already visible content block should never shift it.
            // Only the separate table-of-contents action needs to scroll the preview.
            if (revealPreview) syncScrollToLine(line, 'top');
            setCursorHighlight(line);
            postPreviewMessage({ command: 'scrollToLine', line: line });
        }

        function scrollToLine(line) {
            navigateToSource(line, true);
        }

        // Delegation also handles content inserted by incremental refresh.
        let previewPointerOrigin = null;
        previewDiv.addEventListener('pointerdown', event => {
            previewPointerOrigin = { x: event.clientX, y: event.clientY };
        });
        previewDiv.addEventListener('pointercancel', () => { previewPointerOrigin = null; });
        previewDiv.addEventListener('click', event => {
            const origin = previewPointerOrigin;
            previewPointerOrigin = null;
            if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
            if (!(event.target instanceof Element)) return;
            if (origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 5) return;
            const selection = window.getSelection();
            if (selection && !selection.isCollapsed && (previewDiv.contains(selection.anchorNode) || previewDiv.contains(selection.focusNode))) return;
            // Preserve interactive content (links, image viewer/resize, Mermaid controls).
            if (event.target.closest('a, button, input, textarea, select, summary, label, img, .image-resizable, .mermaid-block, [contenteditable]')) return;
            const block = event.target.closest('p[data-line], li[data-line], blockquote[data-line], tr[data-line], .heading[data-line]');
            if (block && previewDiv.contains(block)) navigateToSource(Number(block.dataset.line));
        });

        previewDiv.addEventListener('pointerdown', beginPreviewInteraction);
        previewDiv.addEventListener('wheel', beginPreviewInteraction, { passive: true });
        previewDiv.addEventListener('touchstart', beginPreviewInteraction, { passive: true });
        previewDiv.addEventListener('keydown', event => {
            if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) beginPreviewInteraction();
        });
        previewDiv.addEventListener('scroll', () => {
            if (!scrollSyncEnabled || isSyncingPreviewFromEditor || activeScrollSyncSource !== 'preview' || scrollSyncTimeout) return;
            const gestureContext = previewContext;
            scrollSyncTimeout = setTimeout(() => {
                scrollSyncTimeout = undefined;
                if (gestureContext !== previewContext) return;
                if (!scrollSyncEnabled || isSyncingPreviewFromEditor || activeScrollSyncSource !== 'preview') return;
                const top = previewDiv.getBoundingClientRect().top + 24;
                let closest = null;
                let distance = Infinity;
                sourceElements().forEach(el => {
                    const rect = el.getBoundingClientRect();
                    if (!rect.height) return;
                    const d = top < rect.top ? rect.top - top : top > rect.bottom ? top - rect.bottom : 0;
                    if (d < distance) { closest = el; distance = d; }
                });
                if (closest) {
                    const start = Number(closest.dataset.line);
                    const end = Number(closest.dataset.lineEnd ?? start);
                    const rect = closest.getBoundingClientRect();
                    const fraction = end > start && !closest.matches('tr') ? Math.max(0, Math.min(1, (top - rect.top) / Math.max(1, rect.height))) : 0;
                    const line = Math.min(end, start + Math.floor(fraction * (end - start + 1)));
                    if (line !== lastEditorSyncedLine) {
                        lastEditorSyncedLine = line;
                        postPreviewMessage({ command: 'scrollEditorToLine', line: line });
                    }
                }
            }, 32);
        });

        // 监听来自扩展的消息
        window.addEventListener('message', event => {
            const message = event.data;
            if (message.command !== 'updatePreviewContent' && message.context !== previewContext) return;
            if (message.command === 'syncScroll') {
                if (message.mode === 'cursor' && !networkDialog.hidden) closeNetworkDialog();
                // A manual scroll changes the viewport, not the actual cursor.
                if (message.mode === 'cursor' && Number.isInteger(message.line)) setCursorHighlight(message.line);
                if (scrollSyncEnabled && Number.isInteger(message.line)) {
                    setScrollSyncSource('editor');
                    requestedAnchor = { line: message.line, mode: message.mode === 'cursor' ? 'cursor' : 'top' };
                    syncScrollToLine(requestedAnchor.line, requestedAnchor.mode);
                }
            } else if (message.command === 'scrollToInsertedImage') {
                const context = message.context;
                const imageId = message.imageId;
                const targetLine = message.line;
                // Resolve only a source ID from this exact render; never select later images.
                requestAnimationFrame(() => {
                    if (context !== previewContext) return;
                    const targetImg = typeof imageId === 'string' && /^[a-f0-9]{24}$/.test(imageId)
                        ? previewDiv.querySelector('img[data-image-id="' + imageId + '"]') : null;
                    const target = targetImg || (Number.isInteger(targetLine) ? findSourceElement(targetLine, true) : null);
                    if (!target) return;
                    setScrollSyncSource('editor');
                    requestedAnchor = scrollSyncEnabled ? { line: targetLine, mode: 'cursor' } : null;
                    lockPreviewSyncFromEditor();
                    target.scrollIntoView({ behavior: 'auto', block: 'center' });
                });
            } else if (message.command === 'updatePreviewContent') {
                // Invalidate stale gestures and dialogs before replacing their source mapping.
                if (typeof message.context !== 'string' || !/^[a-f0-9]{32}$/.test(message.context)) return;
                if (!networkDialog.hidden) closeNetworkDialog();
                previewContext = message.context;
                lockPreviewSyncFromEditor();
                const scrollTop = previewDiv.scrollTop;
                previewDiv.innerHTML = message.html;
                // 更新目录（带折叠功能）
                const tocContainer = document.getElementById('toc-container');
                if (tocContainer && message.toc) {
                    tocData = message.toc;
                    tocContainer.innerHTML = buildTocHtml(message.toc);
                    initTocHeights();
                }
                // 恢复滚动位置
                previewDiv.scrollTop = scrollTop;
                // 重新绑定图片点击事件
                initImageClickHandlers();
                initializeMermaidBlocks();
                observePreviewLayout();
                if ('cursorLine' in message) setCursorHighlight(message.cursorLine);
                else if (Number.isInteger(message.initialLine)) setCursorHighlight(message.initialLine);
                else setCursorHighlight(cursorHighlightLine);
                if (Number.isInteger(message.initialLine)) {
                    setScrollSyncSource('editor');
                    requestedAnchor = scrollSyncEnabled ? { line: message.initialLine, mode: 'cursor' } : null;
                }
                scheduleAnchorCorrection();
            }
        });

        // 生成可折叠目录 HTML
        function buildTocHtml(toc) {
            if (!toc || toc.length === 0) {
                return '<div class="no-toc">暂无标题</div>';
            }
            
            let tocIndex = 0;
            
            function buildTree(parentLevel) {
                let result = '';
                while (tocIndex < toc.length) {
                    const item = toc[tocIndex];
                    
                    if (item.level <= parentLevel) {
                        break;
                    }
                    
                    const hasChildren = tocIndex + 1 < toc.length && toc[tocIndex + 1].level > item.level;
                    const indent = (item.level - 1) * 16;
                    
                    if (hasChildren) {
                        result += '<div class="toc-group" data-level="' + item.level + '">';
                        result += '<div class="toc-item" style="padding-left: ' + indent + 'px;" data-line="' + item.line + '">';
                        result += '<span class="toc-toggle">▼</span>';
                        result += '<span class="toc-text">' + escapeHtmlJs(item.text) + '</span>';
                        result += '</div>';
                        result += '<div class="toc-children">';
                        tocIndex++;
                        result += buildTree(item.level);
                        result += '</div></div>';
                    } else {
                        result += '<div class="toc-item" style="padding-left: ' + indent + 'px;" data-line="' + item.line + '">';
                        result += '<span class="toc-toggle-placeholder"></span>';
                        result += '<span class="toc-text">' + escapeHtmlJs(item.text) + '</span>';
                        result += '</div>';
                        tocIndex++;
                    }
                }
                return result;
            }
            
            return buildTree(0);
        }
        
        function escapeHtmlJs(text) {
            return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        }

        function sourceElements() {
            return previewDiv.querySelectorAll('[data-line]');
        }

        function findSourceElement(line, exact = false) {
            let previous = null;
            for (const el of sourceElements()) {
                const start = Number(el.dataset.line);
                const end = el.dataset.lineEnd === undefined ? start : Number(el.dataset.lineEnd);
                if (line >= start && line <= end) return el;
                if (start > line) return exact ? null : previous || el;
                previous = el;
            }
            return exact ? null : previous;
        }

        function setCursorHighlight(line) {
            cursorHighlightLine = Number.isInteger(line) && line >= 0 ? line : null;
            const next = cursorHighlightLine === null ? null : findSourceElement(cursorHighlightLine, true);
            const old = previewDiv.querySelector('.md-cursor-active');
            if (old === next) return;
            if (old) old.classList.remove('md-cursor-active');
            if (next) next.classList.add('md-cursor-active');
        }

        function syncScrollToLine(line, mode) {
            const element = findSourceElement(line);
            if (!element) return;
            // Client rectangles account for the toolbar, scroll container offset, and
            // nested table rows; offsetTop does not share the container coordinate system.
            const viewport = previewDiv.getBoundingClientRect();
            const rect = element.getBoundingClientRect();
            const top = rect.top - viewport.top;
            const bottom = rect.bottom - viewport.top;
            const h = previewDiv.clientHeight;
            if (mode === 'cursor' && ((top >= 8 && bottom <= h - 8) ||
                (rect.height > h - 16 && bottom > 24 && top < h - 24))) return;
            const margin = mode === 'cursor' ? Math.max(16, (h - Math.min(rect.height, h)) * 0.35) : 24;
            const start = Number(element.dataset.line);
            const end = Number(element.dataset.lineEnd ?? start);
            const fraction = mode === 'top' && end > start && !element.matches('tr') ? Math.max(0, Math.min(1, (line - start) / (end - start + 1))) : 0;
            const destination = Math.max(0, Math.min(previewDiv.scrollHeight - h, previewDiv.scrollTop + top + fraction * rect.height - margin));
            if (Math.abs(previewDiv.scrollTop - destination) < 1) return;
            lockPreviewSyncFromEditor();
            previewDiv.scrollTo({ top: destination, behavior: 'auto' });
        }

        // Images and Mermaid can change height after the initial scroll. Maintain
        // the logical source anchor, but never override a user's preview gesture.
        function scheduleAnchorCorrection() {
            if (layoutFrame) return;
            layoutFrame = requestAnimationFrame(() => {
                layoutFrame = undefined;
                if (scrollSyncEnabled && activeScrollSyncSource === 'editor' && requestedAnchor) {
                    syncScrollToLine(requestedAnchor.line, requestedAnchor.mode);
                }
            });
        }
        const layoutObserver = new ResizeObserver(scheduleAnchorCorrection);
        function observePreviewLayout() {
            layoutObserver.disconnect();
            layoutObserver.observe(previewDiv);
            for (const child of previewDiv.children) layoutObserver.observe(child);
        }
        observePreviewLayout();
        setCursorHighlight(${JSON.stringify(initialLine ?? null)});
        if (scrollSyncEnabled && ${JSON.stringify(initialLine ?? null)} !== null) {
            requestedAnchor = { line: ${JSON.stringify(initialLine ?? null)}, mode: 'cursor' };
            scheduleAnchorCorrection();
        }
    </script>
</body>
</html>`;
}

async function insertMarkdownAtCursorAndRefreshPreview(target: EditTarget, markdown: string): Promise<boolean> {
    if (!validEditTarget(target)) {
        vscode.window.showWarningMessage('文档或光标已变化，已取消插入，请重新操作');
        return false;
    }
    const { editor, document, version } = target;
    const position = new vscode.Position(target.active.line, target.active.character);
    const startOffset = document.offsetAt(position);
    const success = await editor.edit(editBuilder => editBuilder.insert(position, markdown));
    if (success && currentPanel && currentDocument === document && currentEditor === editor &&
        document.version === version + 1 && document.getText().slice(startOffset, startOffset + markdown.length) === markdown) {
        updatePreview(document, currentPanel);
        const snapshot = previewImageSnapshot!;
        let imageId: string | undefined;
        let line = position.line;
        let firstOffset = Infinity;
        for (const [id, image] of snapshot.targets) {
            const offset = document.offsetAt(new vscode.Position(image.line, image.start));
            if (offset >= startOffset && offset + image.source.length <= startOffset + markdown.length && offset < firstOffset) {
                imageId = id;
                firstOffset = offset;
                line = image.line;
            }
        }
        snapshot.panel.webview.postMessage({ command: 'scrollToInsertedImage', line, imageId, context: snapshot.context });
    }
    return success;
}

function ensureImageDirectory(imagesDir: string) {
    if (!fs.existsSync(imagesDir)) fs.mkdirSync(imagesDir, { recursive: true });
    const stat = fs.lstatSync(imagesDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('图片目录必须是普通本地文件夹');
}

async function insertImageFromFileAndGetMarkdown(
    document: vscode.TextDocument, guard = () => true
): Promise<{ markdown: string } | null> {
    if (document.uri.scheme !== 'file') {
        vscode.window.showWarningMessage('请先保存 Markdown 文件到本地后再插入图片');
        return null;
    }
    const docDir = path.dirname(document.uri.fsPath);
    const imagesDir = path.join(docDir, 'images');
    const uris = await vscode.window.showOpenDialog({
        canSelectMany: true,
        openLabel: '插入',
        defaultUri: vscode.Uri.file(docDir),
        filters: {
            图片: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico']
        }
    });
    if (!uris?.length || !guard()) {
        return null;
    }

    const resolvedDocDir = path.resolve(docDir);
    const resolvedImagesDir = path.resolve(imagesDir);
    const baseStamp = new Date().toISOString().replace(/[:.]/g, '-');
    const lines: string[] = [];
    const errors: string[] = [];
    const created: string[] = [];
    const cancel = () => {
        for (const file of created) { try { fs.unlinkSync(file); } catch {} }
        return null;
    };

    for (let i = 0; i < uris.length; i++) {
        if (!guard()) return cancel();
        if (uris[i].scheme !== 'file') continue;
        const srcPath = uris[i].fsPath;
        try {
            const resolvedSrc = path.resolve(srcPath);
            const ext = path.extname(srcPath).toLowerCase();
            if (!/^\.(png|jpe?g|gif|webp|bmp|svg|ico)$/.test(ext) || !fs.statSync(srcPath).isFile()) throw new Error('不支持的图片文件类型');
            const relUnderImages = path.relative(resolvedImagesDir, resolvedSrc);
            const alreadyInDocumentImages =
                relUnderImages !== '' &&
                !relUnderImages.startsWith('..') &&
                !path.isAbsolute(relUnderImages);

            if (alreadyInDocumentImages) {
                const relativePath = path.relative(resolvedDocDir, resolvedSrc).replace(/\\/g, '/');
                if (relativePath.startsWith('..') || !relativePath) {
                    errors.push(`${path.basename(srcPath)}: 无法计算相对路径`);
                    continue;
                }
                ensureImageDirectory(imagesDir);
                const markup = markdownLocalImage(relativePath);
                if (!resolveLocalImage(markup.slice(9, -1), docDir, [docDir])) throw new Error('不允许的本地图片路径');
                lines.push(markup);
            } else {
                ensureImageDirectory(imagesDir);

                const destName = `image-${baseStamp}-${i}${ext}`;
                const destPath = path.join(imagesDir, destName);
                await fs.promises.copyFile(srcPath, destPath, fs.constants.COPYFILE_EXCL);
                created.push(destPath);
                const relativePath = `images/${destName}`.replace(/\\/g, '/');
                lines.push(markdownLocalImage(relativePath));
            }
        } catch (error) {
            errors.push(`${path.basename(srcPath)}: ${(error as Error).message}`);
        }
    }

    if (!guard()) return cancel();
    if (lines.length === 0) {
        if (errors.length > 0) {
            vscode.window.showErrorMessage(
                `插入图片失败: ${errors[0]}${errors.length > 1 ? `（共 ${errors.length} 个错误）` : ''}`
            );
        }
        return null;
    }

    const markdown = lines.join('\n');
    if (errors.length > 0) {
        vscode.window.showWarningMessage(`已插入 ${lines.length} 张，${errors.length} 张失败`);
    } else if (lines.length === 1) {
        vscode.window.showInformationMessage('已插入 1 张图片');
    } else {
        vscode.window.showInformationMessage(`已插入 ${lines.length} 张图片`);
    }

    return { markdown };
}

// Native OS clipboard; one shared implementation for toolbar and smart paste.
async function smartPaste(editor: vscode.TextEditor) {
    const target = captureEditTarget(editor);
    if (target.document.uri.scheme === 'file' && (process.platform === 'darwin' || process.platform === 'win32')) {
        try {
            if (await readClipboardImage()) {
                if (!validEditTarget(target)) return;
                const result = await pasteImageAndGetMarkdown(target.document, () => validEditTarget(target));
                if (result) await insertMarkdownAtCursorAndRefreshPreview(target, result.markdown);
                return;
            }
        } catch (error) {
            vscode.window.showWarningMessage('无法读取系统图片剪贴板，将执行普通粘贴：' + (error as Error).message);
        }
    }
    if (validEditTarget(target)) await vscode.commands.executeCommand('editor.action.clipboardPasteAction');
}

async function pasteImageAndGetMarkdown(document: vscode.TextDocument, guard = () => true): Promise<{markdown: string, imagePath: string} | null> {
    if (!guard()) return null;
    if ((process.platform !== 'darwin' && process.platform !== 'win32') || document.uri.scheme !== 'file') {
        vscode.window.showWarningMessage('请在 Windows 或 macOS 的本地已保存 Markdown 文件中粘贴图片');
        return null;
    }
    let imagePath: string | undefined;
    try {
        const imagesDir = path.join(path.dirname(document.uri.fsPath), 'images');
        ensureImageDirectory(imagesDir);
        const imageName = 'image-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(8).toString('hex') + '.png';
        const candidate = path.join(imagesDir, imageName);
        if (fs.existsSync(candidate)) throw new Error('图片文件名冲突');
        imagePath = candidate;
        if (!await readClipboardImage(imagePath)) {
            vscode.window.showWarningMessage('剪贴板中没有 PNG 或 TIFF 图片');
            return null;
        }
        if (!guard()) { try { fs.unlinkSync(imagePath); } catch {} return null; }
        if (!isPngFile(imagePath)) throw new Error('剪贴板未返回有效 PNG 图片（最大 50 MB）');
        const relativePath = 'images/' + imageName;
        vscode.window.showInformationMessage('图片已保存到 ' + relativePath);
        return { markdown: '![image](' + relativePath + ')', imagePath };
    } catch (error) {
        if (imagePath) { try { fs.unlinkSync(imagePath); } catch {} }
        vscode.window.showErrorMessage('粘贴图片失败: ' + (error as Error).message);
        return null;
    }
}

async function applySelectionFormat(target: EditTarget, format: string): Promise<void> {
    if (!validEditTarget(target)) return;
    const {editor, document: doc, selection} = target;
    const text = doc.getText(selection);
    if (!text.trim() || /[\r\n]/.test(text)) {
        vscode.window.showInformationMessage('请先在 Markdown 编辑器中选中一行内的文字');
        return;
    }
    let replacement: string | undefined;
    if (format === 'link') {
        const url = await vscode.window.showInputBox({
            title: '插入链接', prompt: '输入 HTTPS、HTTP 或 mailto 链接',
            validateInput: value => safeExternalUrl(value.trim()) ? undefined : '请输入有效链接'
        });
        if (!url || !validEditTarget(target)) return;
        const safe = safeExternalUrl(url.trim());
        if (safe && !/[\[\]]/.test(text)) replacement = '[' + text + '](<' + safe.replace(/</g, '%3C').replace(/>/g, '%3E') + '>)';
    } else {
        replacement = formatSelectedText(text, format);
    }
    if (replacement === undefined || !validEditTarget(target)) return;
    const start = doc.offsetAt(selection.start);
    if (await editor.edit(builder => builder.replace(selection, replacement!)) && !doc.isClosed && currentEditor === editor && currentDocument === doc && doc.version === target.version + 1) {
        editor.selection = new vscode.Selection(doc.positionAt(start), doc.positionAt(start + replacement.length));
        if (currentPanel && doc === currentDocument) updatePreview(doc, currentPanel);
    }
}

export function deactivate() {}
