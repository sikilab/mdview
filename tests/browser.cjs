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
const markdown = [
'# 测试标题','## 二级目录','**bold** [safe](https://example.com) <red>需要复核</red> <blue>蓝色信息</blue> <green>绿色完成</green> <orange>橙色提醒</orange> <yellow>黄色提示</yellow> <purple>紫色说明</purple> <gray>灰色备注</gray> ==重要== ~~删除~~',
'<scr'+'ipt>window.pwned=1</scr'+'ipt>', '[bad](command:test)', '![bad](javascript:alert(1))',
'```mermaid','flowchart TD',' A[企业任务设置] --> B[生成或更新属期任务]',' B --> C{是否需要创建任务}',' C -->|需要| D[创建待交接任务]',' C -->|不需要| E[不创建任务]',' D --> F{申报结果}',' F -->|异常| G[申报异常]',' F -->|正常| H[申报待确认]',' H --> I{扣款结果}',' I -->|正常| J[已完成]',' I -->|异常| K[扣款异常]','```',
'```mermaid','sequenceDiagram',' participant Alice as 产品经理',' participant Bob as 业务系统',' Alice->>Bob: 发起申报',' Bob-->>Alice: 确认结果',' Note over Alice,Bob: 核对申报信息','```',
'```mermaid','%%{init: {"securityLevel":"loose"}}%%','flowchart TD',' A-->B','```'
].join('\n');
const document={uri:uri(path.join(root,'test.md'))};
const server=http.createServer((req,res)=>{
  const url = new URL(req.url,'http://localhost');
  if(url.pathname === '/') { const webview={cspSource:"'self'",asWebviewUri: u=>'/'+path.relative(root,u.fsPath)};
    const parsed=parseMarkdown(markdown,document,webview); let html=getWebviewContent(parsed.html,parsed.toc,webview,uri(root));
    const light = url.searchParams.get('theme') === 'light';
    html = html.replace('<body>', '<body class="' + (light ? 'vscode-light' : 'vscode-dark') + '">');
    const injected = light ? '--vscode-editor-background:#fff;--vscode-editor-foreground:#202b3c;--vscode-sideBar-background:#f3f5f8;--vscode-panel-border:#dbe0e8;--vscode-descriptionForeground:#526078;--vscode-foreground:#334155;--vscode-button-secondaryBackground:#e5e9f2;--vscode-button-secondaryForeground:#26354d;--vscode-button-background:#1633bb;--vscode-button-foreground:#fff;--vscode-input-background:#fff;--vscode-input-foreground:#22324b;--vscode-editorWidget-background:#fff;' : '--vscode-editor-background:#141a22;--vscode-editor-foreground:#e2e8f0;--vscode-sideBar-background:#1b2430;--vscode-panel-border:#46546a;--vscode-descriptionForeground:#bac8dc;--vscode-foreground:#e2e8f0;--vscode-button-secondaryBackground:#283648;--vscode-button-secondaryForeground:#e2e8f0;--vscode-button-background:#8bb4ff;--vscode-button-foreground:#142338;--vscode-input-background:#202c3d;--vscode-input-foreground:#e2e8f0;--vscode-editorWidget-background:#202c3d;';
    html=html.replace('<style>','<style>body{'+injected+'}');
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
    const page=await browser.newPage({viewport:{width:1150,height:820}});
    const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error') console.log('browser console:',m.text());});
    await page.addInitScript(()=>{window.messages=[];window.acquireVsCodeApi=()=>({postMessage:m=>window.messages.push(m)});});
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1kAAAAASUVORK5CYII=','base64');
    await page.route('https://example.com/example.png', route=>route.fulfill({status:200,contentType:'image/png',body:png}));
    const url='http://127.0.0.1:'+server.address().port;
    await page.goto(url);
    await page.waitForFunction(()=>document.querySelectorAll('.mermaid-render-target svg').length===2,{},{timeout:30000});
    assert.equal(await page.evaluate(()=>window.pwned),undefined);
    assert.equal(await page.locator('#preview a').count(),1);
    assert.equal(await page.locator('.mermaid-block-error').count(),1);
    assert.ok((await page.locator('.mermaid-render-target').first().innerText()).includes('企业任务设置'));
    async function chartColors() {
      return page.evaluate(()=>{
        const block=document.querySelector('.mermaid-block');
        const svg=block.querySelector('svg');
        const shape=svg.querySelector('.node rect, .node polygon');
        const label=svg.querySelector('.node text, .node .label text, .node tspan');
        const line=svg.querySelector('.flowchart-link, .edge-thickness-normal');
        const seq=document.querySelectorAll('.mermaid-block')[1].querySelector('svg');
        return {bg:getComputedStyle(block.querySelector('.mermaid-diagram-preview')).backgroundColor,
          shape:shape&&getComputedStyle(shape).fill,label:label&&getComputedStyle(label).fill,
          line:line&&getComputedStyle(line).stroke,seqText:seq.querySelector('.messageText')&&getComputedStyle(seq.querySelector('.messageText')).fill,
          width:svg.getBoundingClientRect().width,height:svg.getBoundingClientRect().height,viewBox:Array.from(['x','y','width','height'].map(k=>svg.viewBox.baseVal[k])),bbox:Array.from(['x','y','width','height'].map(k=>svg.getBBox()[k])),svgChildren:Array.from(svg.children).map(e=>[e.tagName,e.getAttribute('class')])};
      });
    }
    const dark=await chartColors(); console.log('dark',dark);
    const colors=['red','orange','yellow','green','blue','purple','gray'];
    const darkColors=await page.evaluate(cs=>cs.map(c=>getComputedStyle(document.querySelector('#preview .md-'+c)).color),colors);
    assert.equal(new Set(darkColors).size,7);
    assert.equal(dark.bg,'rgb(23, 33, 47)');
    assert.ok(dark.width>180 && dark.height>100);
    await page.setViewportSize({width:1150,height:1300});
    await page.locator('.mermaid-block').first().screenshot({path:'/tmp/mdview-dark.png'});
    await page.evaluate(()=>document.body.className='vscode-light');
    await page.waitForFunction(()=>document.querySelectorAll('.mermaid-render-target svg').length===2);
    const light=await chartColors(); console.log('light',light);
    const lightColors=await page.evaluate(cs=>cs.map(c=>getComputedStyle(document.querySelector('#preview .md-'+c)).color),colors);
    assert.equal(new Set(lightColors).size,7);
    for(let i=0;i<colors.length;i++) assert.notEqual(lightColors[i],darkColors[i]);
    assert.equal(light.bg,'rgb(255, 255, 255)');
    assert.notEqual(light.shape,dark.shape);
    assert.notEqual(light.label,dark.label);
    assert.notEqual(light.line,dark.line);
    assert.notEqual(light.seqText,dark.seqText);
    await page.locator('.mermaid-block').first().screenshot({path:'/tmp/mdview-light.png'});
    await page.setViewportSize({width:1150,height:820});
    await page.goto(url+'/?theme=light');
    await page.waitForFunction(()=>document.querySelectorAll('.mermaid-render-target svg').length===2);
    assert.equal((await chartColors()).bg,'rgb(255, 255, 255)');
    await page.locator('.toc-toggle').first().click();
    assert.equal(await page.locator('.toc-toggle.collapsed').count(),1);
    await page.locator('.toc-toggle').first().click();
    await page.locator('.toc-text').last().click();
    assert.ok(await page.evaluate(()=>window.messages.some(m=>m.command==='scrollToLine')));
    assert.equal(await page.locator('#preview .md-red').first().innerText(),'需要复核');
    for (const color of ['red','orange','yellow','green','blue','purple','gray']) {
      await page.locator('#colorMenu summary').click();
      await page.locator('[data-format="'+color+'"]').click();
      assert.ok(await page.evaluate(c=>window.messages.some(m=>m.command==='formatSelection'&&m.format===c),color));
      assert.ok(await page.locator('#preview .md-'+color).count());
    }
    await page.locator('#colorMenu summary').click();
    await page.locator('[data-format="clearColor"]').click();
    assert.ok(await page.evaluate(()=>window.messages.some(m=>m.command==='formatSelection'&&m.format==='clearColor')));

    assert.ok(await page.evaluate(()=>window.messages.some(m=>m.command==='formatSelection'&&m.format==='red')));
    await page.locator('#imageMenu summary').click();
    await page.locator('#insertImageBtn').click();
    await page.locator('#imageMenu summary').click();
    await page.locator('#insertImageFromFileBtn').click();
    await page.locator('#imageMenu summary').click();
    await page.locator('#insertNetworkImageBtn').click();
    await page.locator('#networkImageUrl').fill('javascript:alert(1)');
    await page.locator('#networkImageLoad').click();
    assert.equal(await page.locator('#networkImageConfirm').isDisabled(),true);
    await page.locator('#networkImageUrl').fill('https://example.com/example.png');
    await page.locator('#networkImageLoad').click();
    await page.locator('#networkImageConfirm:enabled').waitFor();
    await page.locator('#networkImageConfirm').click();
    assert.ok(await page.evaluate(()=>window.messages.some(m=>m.command==='insertNetworkImage'&&m.url==='https://example.com/example.png')));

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
