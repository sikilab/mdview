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

// Keep pathological input out of the extension-host's expensive inline parser.
// Very long physical lines are retained verbatim as escaped text, not truncated.
export const MAX_INLINE_LENGTH = 16384;

function makeNextFinder(text: string) {
    const cache = new Map<string, { from: number; at: number }>();
    return (needle: string, from: number): number => {
        const prev = cache.get(needle);
        if (prev && from >= prev.from && (prev.at < 0 || from <= prev.at)) return prev.at;
        const at = text.indexOf(needle, from);
        cache.set(needle, { from, at });
        return at;
    };
}

interface LinkToken { end: number; label: string; ref: string; image: boolean; width?: number; baseEnd: number; }

// A deterministic destination reader: no nested, overlapping whitespace wildcards.
function makeLinkReader(text: string, next = makeNextFinder(text)) {
    const destinations = new Map<number, { ref: string; baseEnd: number } | null>();
    const skipSpace = (i: number) => {
        while (i < text.length && /\s/.test(text[i])) i++;
        return i;
    };
    function destination(close: number): { ref: string; baseEnd: number } | null {
        if (destinations.has(close)) return destinations.get(close)!;
        let value: { ref: string; baseEnd: number } | null = null;
        if (text[close + 1] === '(') {
            const start = skipSpace(close + 2);
            if (text[start] === '<') {
                const end = next('>', start + 1);
                if (end >= 0) {
                    let after = skipSpace(end + 1);
                    if (after > end + 1 && (text[after] === '"' || text[after] === "'")) {
                        const titleEnd = next(text[after], after + 1);
                        after = titleEnd < 0 ? text.length : skipSpace(titleEnd + 1);
                    }
                    if (text[after] === ')') value = { ref: text.slice(start + 1, end), baseEnd: after + 1 };
                }
            } else {
                const end = next(')', start);
                if (end >= 0) {
                    let ref = text.slice(start, end).trim();
                    // Preserve the existing optional quoted title on raw destinations.
                    const quote = ref.at(-1);
                    if (quote === '"' || quote === "'") {
                        const opening = ref.lastIndexOf(quote, ref.length - 2);
                        if (opening > 0 && /\s/.test(ref[opening - 1])) ref = ref.slice(0, opening).trimEnd();
                    }
                    value = { ref, baseEnd: end + 1 };
                }
            }
        }
        destinations.set(close, value);
        return value;
    }
    return (start: number): LinkToken | undefined => {
        const image = text.startsWith('![', start);
        if (!image && text[start] !== '[') return undefined;
        const labelStart = start + (image ? 2 : 1);
        const close = next(']', labelStart);
        if (close === -1) return undefined;
        const dest = destination(close);
        if (!dest) return undefined;
        const suffix = /^\{width=(\d{1,4})\}/.exec(text.slice(dest.baseEnd, dest.baseEnd + 13));
        return { ...dest, image, label: text.slice(labelStart, close),
            end: dest.baseEnd + (suffix?.[0].length ?? 0), width: suffix ? Number(suffix[1]) : undefined };
    };
}

export function resizeImageMarkup(source: string, width: number | null): string | undefined {
    if ((width !== null && !validImageWidth(width)) || source.length > MAX_INLINE_LENGTH || /[\r\n]/.test(source)) return undefined;
    const token = makeLinkReader(source)(0);
    if (!token?.image || token.end !== source.length) return undefined;
    return source.slice(0, token.baseEnd) + (width === null ? '' : '{width=' + width + '}');
}

// Encode actual filesystem names once, segment by segment. Keep slash separators;
// escape characters encodeURIComponent leaves unescaped but Markdown treats specially.
export function markdownLocalImage(relativePath: string): string {
    const encoded = relativePath.split('/').map(part => encodeURIComponent(part).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/');
    return '![image](' + encoded + ')';
}

export function renderInline(text: string, imageUri: (src: string) => string | undefined, depth = 0, locateImage?: ImageLocation, baseOffset = 0): string {
    if (depth > 8 || text.length > MAX_INLINE_LENGTH) return escapeHtml(text);
    const next = makeNextFinder(text);
    const readLink = makeLinkReader(text, next);
    const colorToken = /<(?:red|orange|yellow|green|blue|purple|gray)>[^<]*<\/(?:red|orange|yellow|green|blue|purple|gray)>|<mark>[^<]*<\/mark>|<span style="color:\s*(?:red|orange|yellow|green|blue|purple|gray);?">[^<]*<\/span>/iy;
    let result = '', last = 0;
    for (let i = 0; i < text.length;) {
        const ch = text[i];
        let end = i, rendered: string | undefined;
        if (ch === '[' || (ch === '!' && text[i + 1] === '[')) {
            const token = readLink(i);
            if (token) {
                end = token.end;
                const full = text.slice(i, end);
                const label = escapeHtml(token.label), ref = token.ref;
                if (token.image) {
                    const uri = imageUri(ref);
                    const id = uri && locateImage?.(full, baseOffset + i);
                    const attrs = id ? ' data-image-id="' + escapeHtml(id) + '"' : '';
                    const sizing = validImageWidth(token.width) ? 'width:' + token.width + 'px;' : '';
                    rendered = uri ? '<img src="' + escapeHtml(uri) + '" alt="' + label + '" referrerpolicy="no-referrer"' + attrs + ' style="max-width:100%;' + sizing + '">'
                        : '<span class="img-missing">图片未找到或不允许: ' + escapeHtml(ref) + '</span>';
                } else {
                    const url = safeExternalUrl(ref);
                    rendered = (url ? '<a href="' + escapeHtml(url) + '" rel="noopener noreferrer">' + label + '</a>' : label) + escapeHtml(text.slice(token.baseEnd, end));
                }
            }
        } else if (ch === '`') {
            const stop = next(ch, i + 1);
            if (stop > i + 1) { end = stop + 1; rendered = '<code>' + escapeHtml(text.slice(i + 1, stop)) + '</code>'; }
        } else if (ch === '*' || ch === '_' || ch === '=' || ch === '~') {
            const double = text[i + 1] === ch;
            const widths = double ? [2, 1] : [1];
            for (const n of widths) {
                if (n === 1 && (ch === '=' || ch === '~')) continue;
                const stop = next(ch, i + n);
                if (stop <= i + n || !text.startsWith(ch.repeat(n), stop)) continue;
                const tag = ch === '=' ? 'mark' : ch === '~' ? 's' : n === 2 ? 'strong' : 'em';
                end = stop + n;
                rendered = '<' + tag + '>' + renderInline(text.slice(i + n, stop), imageUri, depth + 1, locateImage, baseOffset + i + n) + '</' + tag + '>';
                break;
            }
        } else if (ch === '<') {
            colorToken.lastIndex = i;
            const m = colorToken.exec(text);
            if (m) {
                const full = m[0], colored = parseColorMarkup(full);
                end = i + full.length;
                rendered = /^<mark>/i.test(full) ? '<mark>' + escapeHtml(full.slice(6, -7)) + '</mark>'
                    : colored ? '<span class="md-' + colored.color + '">' + escapeHtml(colored.text) + '</span>' : escapeHtml(full);
            }
        }
        if (rendered !== undefined && end > i) {
            result += escapeHtml(text.slice(last, i)) + rendered;
            i = last = end;
        } else i++;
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
