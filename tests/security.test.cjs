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

test('red tag, legacy red span and strike render without swallowing characters', () => {
  assert.equal(renderInline('前<red>标红文字</red>后 ~~删除线~~ <span style="color:red">旧标记</span>', () => ''),
    '前<span class="md-red">标红文字</span>后 <s>删除线</s> <span class="md-red">旧标记</span>');
  assert.ok(!renderInline('<red onclick="alert(1)">x</red>', ()=>'').includes('<red'));
  assert.ok(!renderInline('<red><script>alert(1)</script></red>', ()=>'').includes('<script'));
});
test('formatting and images validate host messages and construct safe Markdown', () => {
  const {formatSelectedText,markdownImageUrl} = require('../out/previewSecurity');
  assert.equal(formatSelectedText('标红','red'),'<red>标红</red>');
  assert.equal(formatSelectedText('<red>标红</red>','red'),'标红');
  assert.equal(formatSelectedText('两\n行','red'),undefined);
  assert.equal(formatSelectedText('a','__proto__'),undefined);
  assert.equal(formatSelectedText('文字','strike'),'~~文字~~');
  assert.equal(markdownImageUrl('https://example.com/a(b).png?q=1'),'![image](<https://example.com/a(b).png?q=1>)');
  assert.equal(renderInline(markdownImageUrl('https://example.com/a(b).png'), x=>x),'<img src="https://example.com/a(b).png" alt="image" referrerpolicy="no-referrer" style="max-width:100%;">');
  for(const url of ['file:///private/foo','https://x:y@example.com/a','javascript:x','http://example.com/x']) {
    assert.equal(markdownImageUrl(url),undefined);
    assert.equal(validPreviewMessage({command:'insertNetworkImage',url},10),false);
  }
  assert.equal(validPreviewMessage({command:'formatSelection',format:'red'},10),true);
  assert.equal(validPreviewMessage({command:'formatSelection',format:'arbitrary'},10),false);
});
test('macOS and Windows clipboard command arguments are separate from the script', () => {
  const { clipboardInvocation, isPngFile } = require('../out/clipboardImage');
  const vm = require('node:vm');
  const mac = clipboardInvocation('darwin', '/tmp/a\'b.png');
  assert.equal(mac.executable,'/usr/bin/osascript');
  assert.equal(mac.args.at(-1),"/tmp/a'b.png");
  assert.ok(!mac.args[3].includes("/tmp/a'b.png"));
  new vm.Script(mac.args[3]); // syntax, not AppKit runtime
  const win = clipboardInvocation('win32', "C:\\a'b.png");
  assert.equal(win.env.MDVIEW_CLIPBOARD_OUTPUT,"C:\\a'b.png");
  assert.ok(!win.args.at(-1).includes("C:\\a'b.png"));
  assert.equal(clipboardInvocation('linux'),undefined);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'mdview-png-'));
  try {
    const file = path.join(temp,'a.png');
    fs.writeFileSync(file,Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.alloc(24)]));
    assert.equal(isPngFile(file),true);
    fs.writeFileSync(file,'not png');
    assert.equal(isPngFile(file),false);
  } finally {fs.rmSync(temp,{recursive:true,force:true});}
});

test('seven allowed colors, legacy span, repaint, and reset remain safe', () => {
  const {formatSelectedText}=require('../out/previewSecurity');
  for(const color of ['red','orange','yellow','green','blue','purple','gray']) {
    const markup='<'+color+'>中文</'+color+'>';
    assert.equal(renderInline(markup,()=>''),'<span class="md-'+color+'">中文</span>');
    assert.equal(renderInline('<span style="color:'+color+'">中文字</span>',()=>''),'<span class="md-'+color+'">中文字</span>');
    assert.equal(formatSelectedText('中文',color),markup);
    assert.equal(formatSelectedText(markup,'clearColor'),'中文');
    assert.equal(validPreviewMessage({command:'formatSelection',format:color},1),true);
  }
  assert.equal(formatSelectedText('<red>状态</red>','blue'),'<blue>状态</blue>');
  assert.ok(renderInline('<blue>不匹配</red>',()=> '').includes('&lt;blue&gt;'));
  assert.ok(renderInline('<span style="color:blue; background:url(x)">test</span>',()=> '').includes('&lt;span'));
  assert.equal(validPreviewMessage({command:'formatSelection',format:'pink'},1),false);
});
test('image width syntax preserves URL, label and title and only replaces its own suffix', () => {
  const {resizeImageMarkup,validImageWidth}=require('../out/previewSecurity');
  const original='![图](<https://example.com/a(b).png> "title")';
  assert.equal(resizeImageMarkup(original,320),original+'{width=320}');
  assert.equal(resizeImageMarkup(original+'{width=320}',180),original+'{width=180}');
  assert.equal(resizeImageMarkup(original+'{width=320}',null),original);
  assert.equal(resizeImageMarkup('arbitrary text',320),undefined);
  assert.equal(resizeImageMarkup(original+'\nother',320),undefined);
  for (const n of [0,31,4097,-1,1.2,'320',NaN]) assert.equal(validImageWidth(n),false);
  const info=[];
  const rendered=renderInline('前 '+original+'{width=320} 后 '+original, x=>x,0,(source,offset)=>{info.push({source,offset});return 'a'.repeat(24)});
  assert.ok(rendered.includes('width:320px;'));
  assert.equal(info.length,2);
  assert.equal(info[0].offset,2);
  assert.equal(info[0].source,original+'{width=320}');
  assert.equal(info[1].source,original);
  assert.ok(renderInline('[link](https://example.com){width=300}',()=> '').endsWith('{width=300}'));
  const id='a'.repeat(24);
  assert.equal(validPreviewMessage({command:'resizeImage',id,width:320},1),true);
  assert.equal(validPreviewMessage({command:'resizeImage',id,width:null},1),true);
  for (const m of [{id:'bad',width:32},{id,width:'32'},{id,width:4097},{id,width:-32},{id,width:32.5}]) assert.equal(validPreviewMessage({command:'resizeImage',...m},1),false);
});

test('long and malformed inline strings render in bounded time without losing text', () => {
  const {escapeHtml, MAX_INLINE_LENGTH} = require('../out/previewSecurity');
  const {performance} = require('node:perf_hooks');
  const oversized = '['.repeat(40000) + '<script>literal</script>' + '中'.repeat(1000000);
  const start=performance.now();
  assert.equal(renderInline(oversized,()=>undefined),escapeHtml(oversized));
  for (const value of ['['.repeat(16000), '[x]('.repeat(3900), '<red>'.repeat(3100), '[x](<'.repeat(3100), '[x]('.repeat(2000)+' '.repeat(7000)]) {
    assert.ok(value.length<=MAX_INLINE_LENGTH);
    assert.equal(renderInline(value,()=>undefined),escapeHtml(value));
  }
  assert.ok(performance.now()-start<1000,'malformed inputs must not block extension host');
});
