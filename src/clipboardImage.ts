import * as fs from 'fs';
import { execFile } from 'child_process';

// Native macOS pasteboard, no third-party binary or dependency. PNG and TIFF are
// supported; TIFF is converted to PNG by AppKit. Path is passed as argv, not code.
export const MAC_CLIPBOARD_SCRIPT = `
ObjC.import('AppKit');
function run(argv) {
    var board = $.NSPasteboard.generalPasteboard;
    var png = board.dataForType('public.png');
    if (!png || png.isNil()) {
        var tiff = board.dataForType('public.tiff');
        if (!tiff || tiff.isNil()) return 'NO_IMAGE';
        var bitmap = $.NSBitmapImageRep.imageRepWithData(tiff);
        if (!bitmap || bitmap.isNil()) return 'NO_IMAGE';
        png = bitmap.representationUsingTypeProperties(4, $.NSDictionary.dictionary);
    }
    if (!png || png.isNil()) return 'NO_IMAGE';
    if (argv[0] === 'probe') return 'HAS_IMAGE';
    if (!png.writeToFileAtomically(argv[1], false)) throw Error('Unable to save PNG');
    return 'SUCCESS';
}
`;

export const WINDOWS_CLIPBOARD_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
$image = [System.Windows.Forms.Clipboard]::GetImage()
if ($null -eq $image) { Write-Output 'NO_IMAGE'; exit }
try {
    if ($env:MDVIEW_CLIPBOARD_MODE -eq 'probe') { Write-Output 'HAS_IMAGE' }
    else { $image.Save($env:MDVIEW_CLIPBOARD_OUTPUT, [System.Drawing.Imaging.ImageFormat]::Png); Write-Output 'SUCCESS' }
} finally { $image.Dispose() }
`;

export function clipboardInvocation(platform: NodeJS.Platform, output?: string) {
    const mode = output ? 'save' : 'probe';
    if (platform === 'darwin') {
        return { executable: '/usr/bin/osascript', args: ['-l', 'JavaScript', '-e', MAC_CLIPBOARD_SCRIPT, mode, ...(output ? [output] : [])], env: process.env };
    }
    if (platform === 'win32') {
        // Use the system PowerShell executable rather than searching the workspace/PATH.
        const systemRoot = process.env.SystemRoot || 'C:\\Windows';
        return { executable: systemRoot + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
            args: ['-NoProfile', '-NonInteractive', '-STA', '-Command', WINDOWS_CLIPBOARD_SCRIPT],
            env: { ...process.env, MDVIEW_CLIPBOARD_MODE: mode, MDVIEW_CLIPBOARD_OUTPUT: output || '' } };
    }
    return undefined;
}

export function readClipboardImage(output?: string): Promise<boolean> {
    const call = clipboardInvocation(process.platform, output);
    if (!call) return Promise.resolve(false);
    return new Promise((resolve, reject) => {
        execFile(call.executable, call.args, { env: call.env, encoding: 'utf8', timeout: 15000, windowsHide: true, maxBuffer: 64 * 1024 },
            (error, stdout) => {
                if (error) { reject(error); return; }
                const status = stdout.trim();
                if (status === 'NO_IMAGE') { resolve(false); return; }
                if (status !== (output ? 'SUCCESS' : 'HAS_IMAGE')) { reject(new Error('Unexpected clipboard response')); return; }
                resolve(true);
            });
    });
}

export function isPngFile(file: string): boolean {
    try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 24 || stat.size > 50 * 1024 * 1024) return false;
        const fd = fs.openSync(file, 'r');
        try {
            const signature = Buffer.alloc(8);
            return fs.readSync(fd, signature, 0, 8, 0) === 8 && signature.equals(Buffer.from([137,80,78,71,13,10,26,10]));
        } finally { fs.closeSync(fd); }
    } catch { return false; }
}
