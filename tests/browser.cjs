// Real Chromium, mocked extension-host APIs. Does not require installation or market publishing.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');
const root = path.resolve(__dirname, '..');
const uri = p => ({ fsPath:p, scheme:'file', toString(){return p;} });
const vscode = {Uri:{file:uri, joinPath:(base,...parts)=>uri(path.join(base.fsPath,...parts))},workspace:{getWorkspaceFolder:()=>({uri:uri(root)})}};
const filename = path.join(root,'out/extension.js');
const mod = new Module(filename,module);
mod.filename=filename; mod.paths=module.paths;
const requireOriginal = mod.require.bind(mod);
mod.require = name => name==='vscode' ? vscode : requireOriginal(name);
mod._compile(fs.readFileSync(filename,'utf8')+'\nmodule.exports._test={parseMarkdown,getWebviewContent};',filename);
const {parseMarkdown,getWebviewContent}=mod.exports._test;
const markdown = '# 测试标题\n## 二级目录\n**bold** [safe](https://example.com)\n<scr' + 'ipt>window.pwned=1</scr' + 'ipt>\n[bad](command:test)\n![bad](javascript:alert(1))\n```mermaid\nflowchart TD\n A[Start] --> B[End]\n```\n```mermaid\nsequenceDiagram\n Alice->>Bob: Hello\n```\n```mermaid\n%%{init: {"securityLevel":"loose"}}%%\nflowchart TD\n A-->B\n```';
const document={uri:uri(path.join(root,'test.md'))};
const server=http.createServer((req,res)=>{
  const url = new URL(req.url,'http://localhost');
  if(url.pathname === '/') { const webview={cspSource:"'self'",asWebviewUri: u=>'/'+path.relative(root,u.fsPath)};
    const parsed=parseMarkdown(markdown,document,webview); const html=getWebviewContent(parsed.html,parsed.toc,webview,uri(root));
    // VS Code API shim is injected by Playwright before page scripts.
    res.setHeader('Content-Type','text/html'); return res.end(html);
  }
  const file=path.join(root,url.pathname);
  if(!file.startsWith(path.join(root,'media')+path.sep)) { res.writeHead(404); return res.end(); }
  if (fs.existsSync(file)) {res.setHeader('Content-Type','text/javascript'); return res.end(fs.readFileSync(file));}
  res.writeHead(404);res.end();
});
(async()=>{let browser;
  try {
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || chromium.executablePath(),headless:true,args:['--no-sandbox']});
    const page=await browser.newPage({viewport:{width:900,height:700}});
    const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error') console.log('browser console:',m.text());});
    await page.addInitScript(()=>{window.messages=[];window.acquireVsCodeApi=()=>({postMessage:m=>window.messages.push(m)});});
    await page.goto('http://127.0.0.1:'+server.address().port);
    await page.waitForFunction(()=>document.querySelectorAll('.mermaid-render-target svg').length===2,{},{timeout:30000});
    assert.equal(await page.evaluate(()=>window.pwned),undefined);
    assert.equal(await page.locator('#preview a').count(),1);
    assert.equal(await page.locator('.mermaid-block-error').count(),1);
    assert.ok((await page.locator('.mermaid-render-target').first().innerText()).includes('Start'));
    await page.locator('.toc-toggle').first().click();
    assert.equal(await page.locator('.toc-toggle.collapsed').count(),1);
    await page.locator('.toc-toggle').first().click();
    await page.locator('.toc-text').last().click();
    assert.ok(await page.evaluate(()=>window.messages.some(m=>m.command==='scrollToLine')));
    await page.locator('#insertImageBtn').click();
    await page.locator('#insertImageFromFileBtn').click();
    assert.ok(await page.evaluate(()=>window.messages.some(m=>m.command==='insertImageAtCursor')&&window.messages.some(m=>m.command==='insertImageFromFileAtCursor')));
    await page.locator('.mermaid-open-button').first().click();
    await page.locator('#mermaidViewerDialog').waitFor({state:'visible'});
    await page.locator('#mermaidZoomIn').click();
    assert.notEqual(await page.locator('#mermaidScaleLabel').innerText(),'100%');
    await page.setViewportSize({width:320,height:300});
    await page.waitForTimeout(100);
    const rect=await page.locator('#mermaidViewerDialog').boundingBox();
    assert.ok(rect.width<=320 && rect.height<=300,JSON.stringify(rect));
    await page.setViewportSize({width:900,height:700});
    await page.waitForTimeout(100);
    await page.locator('#mermaidClose').click();
    await page.evaluate(()=>window.postMessage({command:'updatePreviewContent', html:'<p data-line="0"><strong>updated</strong></p>', toc:[{level:1,text:'Updated',line:0}]},'*'));
    await page.locator('#preview strong').waitFor();
    assert.equal(await page.locator('#preview strong').innerText(),'updated');
    await page.locator('.toc-text').click();
    assert.ok(await page.evaluate(()=>window.messages.some(m=>m.command==='scrollToLine'&&m.line===0)));
    assert.deepEqual(errors,[]);
    console.log('PASS: Chromium real DOM, strict Mermaid flowchart + sequence diagram, blocked directive, injection, TOC, toolbar, viewer resize and zoom');
  } catch(e) {console.error(e); if(browser){ const pages=browser.contexts().flatMap(c=>c.pages()); if(pages[0])console.log(await pages[0].locator('#preview').innerText().catch(()=>''));}process.exitCode=1;}
  finally {if(browser)await browser.close();server.close();}
})();
