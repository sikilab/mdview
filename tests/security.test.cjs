const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { renderInline, safeExternalUrl, resolveLocalImage, validPreviewMessage } = require('../out/previewSecurity');
test('raw HTML, inline scripts and event attributes are escaped', () => {
  const result = renderInline('<script>alert(1)</script><img src=x onerror=alert(1)>', () => undefined);
  assert.ok(!result.includes('<script>')); assert.ok(!result.includes('<img')); assert.ok(result.includes('&lt;script&gt;'));
});
test('hostile URL protocols and obfuscation are rejected', () => {
  for (const url of ['javascript:alert(1)', 'command:workbench.action.openSettings', 'data:text/html,x', 'file:///etc/passwd', '//server/share', 'https://u:p@example.com', 'java\nscript:x']) assert.equal(safeExternalUrl(url), undefined, url);
  assert.equal(safeExternalUrl('https://example.com/a'), 'https://example.com/a');
  assert.equal(safeExternalUrl('http://example.com/a', true), undefined);
});
test('formatting, marks, links and code preserved', () => {
  assert.equal(renderInline('**hello** *world* ==mark== `<x>` [site](https://example.com)', () => ''), '<strong>hello</strong> <em>world</em> <mark>mark</mark> <code>&lt;x&gt;</code> <a href="https://example.com/" rel="noopener noreferrer">site</a>');
});
test('image paths restrict traversal, network path, and symlink', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdview-test-'));
  try {
    const root = path.join(tmp, 'root'); const doc = path.join(root, 'docs');
    fs.mkdirSync(doc, { recursive: true });
    const image = path.join(root, 'ok file.png');
    const outside = path.join(tmp, 'secret.png');
    fs.writeFileSync(image, 'x'); fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(doc, 'link.png'));
    assert.equal(resolveLocalImage('../ok%20file.png?x#y', doc, [root]), image);
    for (const ref of ['../../secret.png','%2e%2e/%2e%2e/secret.png','link.png','//server/share/a.png','%5c%5cserver%5cshare%5ca.png','C:/foo.png','../ok%00.png','../missing.png','../file.txt']) assert.equal(resolveLocalImage(ref, doc, [root]), undefined, ref);
    assert.equal(resolveLocalImage('../ok%20file.png', doc, []), undefined);
  } finally { fs.rmSync(tmp, { recursive:true, force:true }); }
});
test('image source and alternative text cannot add attributes', () => {
  const output = renderInline('![x" onerror="alert(1)](foo.png)', () => 'https://example.com/image.png');
  assert.ok(output.includes('alt="x&quot; onerror=&quot;alert(1)"'));
  assert.ok(!output.includes(' onerror="'));
});
test('webview protocol accepts only bounded typed actions', () => {
  for (const m of [null, {}, { command:'updateContent',content:'text' }, {command:'pasteImage'}, {command:'scrollToLine',line:-1},{command:'scrollToLine',line:1.5},{command:'scrollToLine',line:10},{command:'setScrollSync',enabled:'true'},{command:'setScrollSyncSource',source:'other'}]) assert.equal(validPreviewMessage(m, 10), false);
  assert.equal(validPreviewMessage({command:'scrollToLine',line:9},10),true);
  assert.equal(validPreviewMessage({command:'setScrollSync',enabled:true},10),true);
});
