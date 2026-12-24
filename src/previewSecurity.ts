import * as fs from 'fs';
import * as path from 'path';

export function escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

export function safeExternalUrl(value: string, image = false): string | undefined {
    if (/[\u0000-\u0020\u007f\\]/.test(value)) return undefined;
    try {
        const url = new URL(value);
        if (url.username || url.password) return undefined;
        if (url.protocol === 'https:' || (!image && (url.protocol === 'http:' || url.protocol === 'mailto:'))) return url.href;
    } catch { /* not an allowed absolute URL */ }
    return undefined;
}

function within(root: string, target: string): boolean {
    const rel = path.relative(root, target);
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

export function resolveLocalImage(ref: string, docDir: string, roots: string[]): string | undefined {
    if (!roots.length || !docDir) return undefined;
    try {
        const decoded = decodeURIComponent(ref.split(/[?#]/)[0]);
        if (!decoded || /[\u0000-\u001f\u007f]/.test(decoded) || /^[\\/]{2}|^[a-z]:|:|^[\\]/i.test(decoded)) return undefined;
        // A single leading slash remains document-relative for compatibility.
        const target = path.resolve(docDir, decoded.replace(/^\//, '').replace(/\\/g, '/'));
        if (!/\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i.test(target)) return undefined;
        const allowed = roots.filter(root => within(path.resolve(root), target));
        if (!allowed.length) return undefined;
        const real = fs.realpathSync(target);
        if (!allowed.some(root => within(fs.realpathSync(root), real)) || !fs.statSync(real).isFile()) return undefined;
        return real;
    } catch { return undefined; }
}

const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray'] as const;
const colorTag = /^<(red|orange|yellow|green|blue|purple|gray)>([^<]*)<\/\1>$/i;
const colorSpan = /^<span style="color:\s*(red|orange|yellow|green|blue|purple|gray);?">([^<]*)<\/span>$/i;
function parseColorMarkup(value: string) {
    const match = colorTag.exec(value) || colorSpan.exec(value);
    return match ? {color: match[1].toLowerCase(), text: match[2]} : undefined;
}

export const MIN_IMAGE_WIDTH = 32;
export const MAX_IMAGE_WIDTH = 4096;
export function validImageWidth(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= MIN_IMAGE_WIDTH && value <= MAX_IMAGE_WIDTH;
}

export type ImageLocation = (source: string, start: number) => string | undefined;

export function resizeImageMarkup(source: string, width: number | null): string | undefined {
    // Only change a recognized image token; never accept arbitrary replacement text.
    if (width !== null && !validImageWidth(width)) return undefined;
    if (!/^!\[[^\]\r\n]*\]\(\s*(?:<[^>\r\n]*>|[^)\r\n]*?)(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)(?:\{width=\d{1,4}\})?$/.test(source)) return undefined;
    const base = source.replace(/\{width=\d{1,4}\}$/, '');
    return base + (width === null ? '' : '{width=' + width + '}');
}

export function renderInline(text: string, imageUri: (src: string) => string | undefined, depth = 0, locateImage?: ImageLocation, baseOffset = 0): string {
    if (depth > 8) return escapeHtml(text);
    const token = /(`[^`]+`)|(!?\[([^\]]*)\]\(\s*(<[^>]*>|[^)]*?)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)(?:\{width=\d{1,4}\})?)|(\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|_[^_]+_|==[^=]+==|~~[^~]+~~)|(<(?:red|orange|yellow|green|blue|purple|gray)>[^<]*<\/(?:red|orange|yellow|green|blue|purple|gray)>|<mark>[^<]*<\/mark>|<span style="color:\s*(?:red|orange|yellow|green|blue|purple|gray);?">[^<]*<\/span>)/gi;
    let result = '', last = 0;
    for (const m of text.matchAll(token)) {
        result += escapeHtml(text.slice(last, m.index));
        const full = m[0];
        if (m[1]) result += '<code>' + escapeHtml(full.slice(1, -1)) + '</code>';
        else if (m[2]) {
            const label = escapeHtml(m[3]);
            const ref = m[4].trim().replace(/^<(.*)>$/, '$1');
            if (full.startsWith('!')) {
                const uri = imageUri(ref);
                const widthMatch = /\{width=(\d{1,4})\}$/.exec(full);
                const width = widthMatch && validImageWidth(Number(widthMatch[1])) ? Number(widthMatch[1]) : undefined;
                const id = uri && locateImage?.(full, baseOffset + (m.index || 0));
                const attrs = id ? ' data-image-id="' + escapeHtml(id) + '"' : '';
                const sizing = width === undefined ? '' : 'width:' + width + 'px;';
                result += uri ? '<img src="' + escapeHtml(uri) + '" alt="' + label + '" referrerpolicy="no-referrer"' + attrs + ' style="max-width:100%;' + sizing + '">'
                    : '<span class="img-missing">图片未找到或不允许: ' + escapeHtml(ref) + '</span>';
            } else {
                const url = safeExternalUrl(ref);
                result += (url ? '<a href="' + escapeHtml(url) + '" rel="noopener noreferrer">' + label + '</a>' : label) + escapeHtml(/\{width=\d{1,4}\}$/.exec(full)?.[0] || '');
            }
        } else if (m[5]) {
            const bold = full.startsWith('**') || full.startsWith('__');
            const mark = full.startsWith('==');
            const strike = full.startsWith('~~');
            const n = bold || mark || strike ? 2 : 1;
            const tag = bold ? 'strong' : mark ? 'mark' : strike ? 's' : 'em';
            result += '<' + tag + '>' + renderInline(full.slice(n, -n), imageUri, depth + 1, locateImage, baseOffset + (m.index || 0) + n) + '</' + tag + '>';
        } else if (/^<mark>/i.test(full)) result += '<mark>' + escapeHtml(full.slice(6, -7)) + '</mark>';
        else {
            const colored = parseColorMarkup(full);
            result += colored ? '<span class="md-' + colored.color + '">' + escapeHtml(colored.text) + '</span>' : escapeHtml(full);
        }
        last = (m.index || 0) + full.length;
    }
    return result + escapeHtml(text.slice(last));
}

export function validPreviewMessage(message: unknown, lineCount: number): boolean {
    if (!message || typeof message !== 'object') return false;
    const m = message as Record<string, unknown>;
    switch (m.command) {
        case 'scrollToLine': case 'scrollEditorToLine':
            return typeof m.line === 'number' && Number.isInteger(m.line) && m.line >= 0 && m.line < lineCount;
        case 'setScrollSync': return typeof m.enabled === 'boolean';
        case 'setScrollSyncSource': return m.source === 'editor' || m.source === 'preview';
        case 'insertImageAtCursor': case 'insertImageFromFileAtCursor': return true;
        case 'formatSelection': return typeof m.format === 'string' && ['bold', 'italic', 'strike', 'mark', 'link', 'clearColor', ...COLORS].includes(m.format);
        case 'resizeImage': return typeof m.id === 'string' && /^[a-f0-9]{24}$/.test(m.id) && (m.width === null || validImageWidth(m.width));
        case 'insertNetworkImage': return typeof m.url === 'string' && m.url.length <= 4096 && !!safeExternalUrl(m.url, true);
        default: return false;
    }
}

export function markdownImageUrl(value: string): string | undefined {
    const url = safeExternalUrl(value, true);
    return url ? '![image](<' + url.replace(/</g, '%3C').replace(/>/g, '%3E') + '>)' : undefined;
}

export function formatSelectedText(text: string, format: string): string | undefined {
    const wrappers: Record<string, [string, string]> = {
        bold: ['**', '**'], italic: ['*', '*'], strike: ['~~', '~~'], mark: ['==', '==']
    };
    if (!text.trim()) return undefined;
    const selectedColor = parseColorMarkup(text);
    if (format === 'clearColor') return selectedColor?.text;
    if ((COLORS as readonly string[]).includes(format)) {
        if (/[\r\n]/.test(text)) return undefined;
        if (selectedColor?.color === format) return selectedColor.text;
        return '<' + format + '>' + (selectedColor?.text ?? text) + '</' + format + '>';
    }
    if (!Object.prototype.hasOwnProperty.call(wrappers, format)) return undefined;
    const [start, end] = wrappers[format];
    // Preserve list/table boundaries: refuse multiline text in the small toolbar.
    if (/[\r\n]/.test(text)) return undefined;
    return text.startsWith(start) && text.endsWith(end) && text.length > start.length + end.length
        ? text.slice(start.length, -end.length) : start + text + end;
}
