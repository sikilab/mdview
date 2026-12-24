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
'![first](https://example.com/example.png){width=240}', '![second](https://example.com/example.png){width=180}', '![local](icon.png){width=120}',
'```mermaid','flowchart TD',' A[企业任务设置] --> B[生成或更新属期任务]',' B --> C{是否需要创建任务}',' C -->|需要| D[创建待交接任务]',' C -->|不需要| E[不创建任务]',' D --> F{申报结果}',' F -->|异常| G[申报异常]',' F -->|正常| H[申报待确认]',' H --> I{扣款结果}',' I -->|正常| J[已完成]',' I -->|异常| K[扣款异常]','```',
'```mermaid','sequenceDiagram',' participant Alice as 产品经理',' participant Bob as 业务系统',' Alice->>Bob: 发起申报',' Bob-->>Alice: 确认结果',' Note over Alice,Bob: 核对申报信息','```',
'```mermaid','%%{init: {"securityLevel":"loose"}}%%','flowchart TD',' A-->B','```'
].join('\n');
const document={uri:uri(path.join(root,'test.md'))};
const testWebview={cspSource:"'self'",asWebviewUri:u=>'/'+path.relative(root,u.fsPath)};
let lastParsed;
const {resizeImageMarkup}=require('../out/previewSecurity');
const duplicate='![a](https://example.com/example.png)';
const offsetFixture=['# title '+duplicate, '| '+duplicate+' | '+duplicate+' |', '| --- | --- |', '| '+duplicate+' | '+duplicate+' |', '**'+duplicate+'**', '```',''+duplicate,'```'].join('\n');
const mapped=parseMarkdown(offsetFixture,document,testWebview);
assert.equal(mapped.imageTargets.size,6);
for(const item of mapped.imageTargets.values()) assert.equal(offsetFixture.split('\n')[item.line].slice(item.start,item.start+item.source.length),item.source);
assert.equal(new Set([...mapped.imageTargets.values()].map(m=>m.line+':'+m.start)).size,6);
const server=http.createServer((req,res)=>{
  const url = new URL(req.url,'http://localhost');
  if(url.pathname === '/') { const webview={cspSource:"'self'",asWebviewUri: u=>'/'+path.relative(root,u.fsPath)};
    const parsed=parseMarkdown(markdown,document,webview); lastParsed=parsed; let html=getWebviewContent(parsed.html,parsed.toc,webview,uri(root));
    const light = url.searchParams.get('theme') === 'light';
    html = html.replace('<body>', '<body class="' + (light ? 'vscode-light' : 'vscode-dark') + '">');
    const injected = light ? '--vscode-editor-background:#fff;--vscode-editor-foreground:#202b3c;--vscode-sideBar-background:#f3f5f8;--vscode-panel-border:#dbe0e8;--vscode-descriptionForeground:#526078;--vscode-foreground:#334155;--vscode-button-secondaryBackground:#e5e9f2;--vscode-button-secondaryForeground:#26354d;--vscode-button-background:#1633bb;--vscode-button-foreground:#fff;--vscode-input-background:#fff;--vscode-input-foreground:#22324b;--vscode-editorWidget-background:#fff;' : '--vscode-editor-background:#141a22;--vscode-editor-foreground:#e2e8f0;--vscode-sideBar-background:#1b2430;--vscode-panel-border:#46546a;--vscode-descriptionForeground:#bac8dc;--vscode-foreground:#e2e8f0;--vscode-button-secondaryBackground:#283648;--vscode-button-secondaryForeground:#e2e8f0;--vscode-button-background:#8bb4ff;--vscode-button-foreground:#142338;--vscode-input-background:#202c3d;--vscode-input-foreground:#e2e8f0;--vscode-editorWidget-background:#202c3d;';
    html=html.replace('<style>','<style>body{'+injected+'}');
    // VS Code API shim is injected by Playwright before page scripts.
    res.setHeader('Content-Type','text/html'); return res.end(html);
  }
  if(url.pathname==='/icon.png') {res.setHeader('Content-Type','image/png'); return res.end(fs.readFileSync(path.join(root,'icon.png')));}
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
    const png=fs.readFileSync(path.join(root,'icon.png'));
    let networkDialogRequests=0;
    await page.route('https://example.com/example.png', route=>route.fulfill({status:200,contentType:'image/png',body:png}));
    await page.route('https://example.com/direct.png', route=>{networkDialogRequests++;return route.fulfill({status:200,contentType:'image/png',body:png});});
    const url='http://127.0.0.1:'+server.address().port;
    await page.goto(url);
    const post = async m=>page.evaluate(data=>{
      if(data.command==='updatePreviewContent' && !data.context) data.context=crypto.randomUUID().replace(/-/g,'');
      else if(!data.context) data.context=previewContext;
      window.postMessage(data,'*');
    },m);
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
    assert.equal(await page.locator('#networkImageConfirm').isDisabled(),true);
    await page.locator('#networkImageUrl').fill('https://example.com/direct.png');
    assert.equal(await page.locator('#networkImageLoad').count(),0);
    await page.locator('#networkImageConfirm:enabled').waitFor();
    await page.locator('#networkImageConfirm').click();
    assert.ok(await page.evaluate(()=>window.messages.some(m=>m.command==='insertNetworkImage'&&m.url==='https://example.com/direct.png')));

    assert.equal(networkDialogRequests,0,'network dialog must not fetch image before Markdown insert');
    // Real browser pointer drag; then simulate the host applying the exact mapped source edit.
    const first=page.locator('#preview img[alt="first"]');
    const second=page.locator('#preview img[alt="second"]');
    const local=page.locator('#preview img[alt="local"]');
    await first.scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>[...document.querySelectorAll('#preview img[data-image-id]')].every(i=>i.complete&&i.naturalWidth>0));
    assert.equal(Math.round((await first.boundingBox()).width),240);
    assert.equal(Math.round((await second.boundingBox()).width),180);
    assert.equal(Math.round((await local.boundingBox()).width),120);
    const imageId=await first.getAttribute('data-image-id');
    const oldTarget=lastParsed.imageTargets.get(imageId);
    assert.ok(oldTarget);
    await first.hover();
    const handle=first.locator('..').locator('.image-resize-handle');
    await handle.hover();
    const handleRect=await handle.boundingBox();
    await page.mouse.move(handleRect.x+10,handleRect.y+10);
    await page.mouse.down();
    await page.mouse.move(handleRect.x-70,handleRect.y-70,{steps:8});
    await page.mouse.up();
    const resize=await page.evaluate(id=>window.messages.findLast(m=>m.command==='resizeImage'&&m.id===id),imageId);
    assert.ok(resize, 'resize sent to host');
    assert.equal(resize.width,160);
    assert.equal(Math.round((await first.boundingBox()).width),160);
    assert.equal(Math.round((await first.boundingBox()).height),160);
    assert.equal(Math.round((await second.boundingBox()).width),180);
    assert.equal(resizeImageMarkup(oldTarget.source,resize.width),'![first](https://example.com/example.png){width=160}');
    const lines=markdown.split('\n');
    lines[oldTarget.line]=lines[oldTarget.line].slice(0,oldTarget.start)+resizeImageMarkup(oldTarget.source,resize.width)+lines[oldTarget.line].slice(oldTarget.start+oldTarget.source.length);
    const updated=parseMarkdown(lines.join('\n'),document,testWebview);
    await post({command:'updatePreviewContent',html:updated.html,toc:updated.toc});
    await page.waitForFunction(oldId=>document.querySelector('#preview img[alt="first"]').dataset.imageId!==oldId,imageId);
    assert.equal(Math.round((await first.boundingBox()).width),160);
    assert.equal(Math.round((await first.boundingBox()).height),160);
    assert.equal(Math.round((await second.boundingBox()).width),180);
    assert.notEqual(await first.getAttribute('data-image-id'),imageId);
    await first.hover();
    await first.locator('..').locator('.image-resize-handle').dblclick();
    assert.ok(await page.evaluate(()=>window.messages.some(m=>m.command==='resizeImage'&&m.width===null)));
    await local.scrollIntoViewIfNeeded();
    await local.hover();
    const localId=await local.getAttribute('data-image-id');
    const localHandle=local.locator('..').locator('.image-resize-handle');
    await localHandle.hover();
    const localRect=await localHandle.boundingBox();
    await page.mouse.move(localRect.x+10,localRect.y+10);
    await page.mouse.down();
    await page.mouse.move(localRect.x+58,localRect.y+58,{steps:6});
    await page.mouse.up();
    assert.ok(await page.evaluate(id=>window.messages.some(m=>m.command==='resizeImage'&&m.id===id&&m.width===168),localId));
    assert.equal(Math.round((await local.boundingBox()).height),168);
    const beforeImageNavigation=await page.evaluate(()=>window.messages.filter(m=>m.command==='scrollToLine').length);
    await first.click();
    await page.locator('#imageModal.active').waitFor();
    assert.equal(await page.evaluate(()=>window.messages.filter(m=>m.command==='scrollToLine').length),beforeImageNavigation);
    await page.locator('.image-modal-close').click();
    await page.evaluate(()=>document.addEventListener('click',e=>{if(e.target.closest('#preview a'))e.preventDefault();},{once:true}));
    await page.locator('#preview a').first().click();
    assert.equal(await page.evaluate(()=>window.messages.filter(m=>m.command==='scrollToLine').length),beforeImageNavigation);
    await page.waitForFunction(()=>document.querySelectorAll('.mermaid-render-target svg').length===2);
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
    await post({command:'updatePreviewContent', html:'<p data-line="0"><strong>updated</strong></p>', toc:[{level:1,text:'Updated',line:0}]});
    await page.locator('#preview strong').filter({hasText:'updated'}).waitFor();
    assert.equal(await page.locator('#preview strong').innerText(),'updated');
    await page.locator('.toc-text').click();
    assert.ok(await page.evaluate(()=>window.messages.some(m=>m.command==='scrollToLine'&&m.line===0)));
    // Reproduce a long PRD with lists, a table in 3.3, and a diagram in 3.4.
    const scrollLines=['# Long PRD', ...Array.from({length:35},(_,i)=>'Paragraph '+i),
      '', '### 3.3 Exception paths', '| Case | Trigger | Result |', '| --- | --- | --- |',
      ...Array.from({length:25},(_,i)=>'| Exception '+i+' | Trigger '+i+' | Result '+i+' |'),
      '### 3.4 Return flow', '```mermaid', 'flowchart TD', ' A-->B', ' B-->C', '```',
      ...Array.from({length:45},(_,i)=>'- List item '+i), '> quoted text', '---', ...Array.from({length:30},(_,i)=>'End '+i)];
    const scrollParsed=parseMarkdown(scrollLines.join('\n'),document,testWebview);
    const row=scrollLines.findIndex(s=>s.startsWith('| Exception 12'));
    const heading=scrollLines.indexOf('### 3.4 Return flow');
    const list=scrollLines.indexOf('- List item 18');
    const block=scrollLines.indexOf('```mermaid');
    const seen=async (line, selector='')=>page.waitForFunction(({line,selector})=>{
        const el=document.querySelector('#preview '+selector+'[data-line="'+line+'"]');
        if(!el) return false;
        const a=el.getBoundingClientRect(), b=document.querySelector('#preview').getBoundingClientRect();
        return a.bottom>b.top+8&&a.top<b.bottom-8;
    },{line,selector});
    const top=()=>page.locator('#preview').evaluate(e=>e.scrollTop);
    await post({command:'updatePreviewContent',html:scrollParsed.html,toc:scrollParsed.toc,initialLine:row});
    await seen(row,'tr');
    const activeBlock=page.locator('#preview .md-cursor-active');
    const waitActive=async(line,tag)=>page.waitForFunction(({line,tag})=>{
      const items=document.querySelectorAll('#preview .md-cursor-active');
      return items.length===1&&items[0].tagName.toLowerCase()===tag&&Number(items[0].dataset.line)===line;
    },{line,tag});
    await waitActive(row,'tr');
    const rowBackground=()=>activeBlock.locator('td').first().evaluate(el=>getComputedStyle(el).backgroundColor);
    const lightHighlight=await rowBackground();
    assert.notEqual(lightHighlight,'rgba(0, 0, 0, 0)');
    assert.equal(await activeBlock.locator('td').count(),3);
    for(const cell of await activeBlock.locator('td').all()) assert.equal(await cell.evaluate(el=>getComputedStyle(el).backgroundColor),lightHighlight);
    assert.notEqual(await page.locator('#preview tr[data-line="'+(row+1)+'"] td').first().evaluate(el=>getComputedStyle(el).backgroundColor),lightHighlight);
    await page.evaluate(()=>document.body.className='vscode-dark');
    assert.notEqual(await rowBackground(),lightHighlight);
    await page.evaluate(()=>document.body.className='vscode-light');
    await page.waitForFunction(()=>document.querySelectorAll('.mermaid-render-target svg').length===1);
    await seen(row,'tr');
    // Simulate a large asynchronous image/layout expansion above the anchored row.
    await page.evaluate(()=>document.querySelector('#preview [data-line="1"]').style.height='1300px');
    await seen(row,'tr');
    await page.evaluate(()=>document.querySelector('#preview [data-line="1"]').style.height='');
    await seen(row,'tr');
    // Explicit preview clicks reverse-navigate the source without moving the preview.
    const sourceClicks=()=>page.evaluate(()=>window.messages.filter(m=>m.command==='scrollToLine'));
    const clickRow=page.locator('#preview tr[data-line="'+(row+1)+'"] td').nth(1);
    await clickRow.scrollIntoViewIfNeeded();
    const beforeRowClick=await top();
    const beforeRowCount=(await sourceClicks()).length;
    await clickRow.click();
    await waitActive(row+1,'tr');
    assert.equal((await sourceClicks()).length,beforeRowCount+1);
    assert.equal((await sourceClicks()).at(-1).line,row+1);
    assert.equal(await top(),beforeRowClick,'preview must not jump on content click');
    await post({command:'syncScroll',mode:'cursor',line:12});
    await waitActive(12,'p');
    const paragraph=page.locator('#preview p[data-line="13"]');
    await paragraph.scrollIntoViewIfNeeded();
    const beforeParagraphClick=await top();
    await paragraph.click();
    await waitActive(13,'p');
    assert.equal((await sourceClicks()).at(-1).line,13);
    assert.equal(await top(),beforeParagraphClick);
    // Selecting text by dragging must not navigate the source.
    const textRect=await paragraph.evaluate(el=>{const r=document.createRange();r.selectNodeContents(el);const b=r.getBoundingClientRect();return {x:b.x,y:b.y,w:b.width,h:b.height};});
    const beforeDrag=(await sourceClicks()).length;
    await page.mouse.move(textRect.x+1,textRect.y+textRect.h/2);
    await page.mouse.down();
    await page.mouse.move(textRect.x+textRect.w-1,textRect.y+textRect.h/2,{steps:8});
    await page.mouse.up();
    assert.ok(await page.evaluate(()=>window.getSelection().toString().length>0));
    assert.equal((await sourceClicks()).length,beforeDrag);
    await page.evaluate(()=>window.getSelection().removeAllRanges());
    await paragraph.click({modifiers:['Shift']});
    assert.equal((await sourceClicks()).length,beforeDrag);
    await page.evaluate(()=>window.getSelection().removeAllRanges());
    // Return to the row before existing automatic-scroll assertions.
    await post({command:'syncScroll',mode:'cursor',line:row});
    await waitActive(row,'tr');
    await post({command:'syncScroll',mode:'top',line:heading});
    await seen(heading,'h3');
    await waitActive(row,'tr'); // Wheel sync must not move the highlight away from cursor.
    const afterHeading=await top();
    await post({command:'syncScroll',mode:'cursor',line:row});
    await seen(row,'tr');
    assert.ok(await top()<afterHeading,'cursor inside previous table must bring actual row into view');
    const alreadyVisible=await top();
    await post({command:'syncScroll',mode:'cursor',line:row});
    await page.waitForTimeout(60);
    assert.equal(await top(),alreadyVisible,'cursor inside viewport must not jump');
    await post({command:'syncScroll',mode:'cursor',line:block+3});
    await seen(block,'.mermaid-block');
    await waitActive(block,'div');
    await post({command:'syncScroll',mode:'cursor',line:list});
    await seen(list,'li');
    await waitActive(list,'li');
    // Highlight follows the actual rendered paragraph, not just the current section.
    await post({command:'syncScroll',mode:'cursor',line:12});
    await waitActive(12,'p');
    await post({command:'syncScroll',mode:'cursor',line:scrollLines.indexOf('')});
    await page.waitForFunction(()=>!document.querySelector('#preview .md-cursor-active'));
    // An incremental refresh uses the current host cursor line instead of stale markup.
    await post({command:'updatePreviewContent',html:scrollParsed.html,toc:scrollParsed.toc,cursorLine:row});
    await waitActive(row,'tr');
    await page.waitForFunction(()=>document.querySelectorAll('.mermaid-render-target svg').length===1);
    // Consecutive top-line events must place exact (nested) table rows at the viewport top.
    for(let l=row-6;l<=row+6;l++){
      await post({command:'syncScroll',mode:'top',line:l});
      await page.waitForFunction(line=>{
        const row=document.querySelector('#preview tr[data-line="'+line+'"]');
        return row&&Math.abs(row.getBoundingClientRect().top-document.querySelector('#preview').getBoundingClientRect().top-24)<3;
      },l);
    }
    await page.evaluate(()=>window.messages=[]);
    await page.locator('#preview').hover();
    // Hover alone must not transfer ownership or echo programmatic scrolling.
    await post({command:'syncScroll',mode:'top',line:row-5});
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(()=>window.messages.filter(m=>m.command==='scrollEditorToLine').length),0);
    // Actual wheel input immediately takes control; intermediate events reach the host.
    await page.mouse.wheel(0,120);
    await page.waitForTimeout(75);
    await page.mouse.wheel(0,140);
    await page.waitForTimeout(75);
    await page.mouse.wheel(0,110);
    await page.waitForTimeout(75);
    const reverse=await page.evaluate(()=>window.messages.filter(m=>m.command==='scrollEditorToLine').map(m=>m.line));
    assert.ok(reverse.length>=2,JSON.stringify(reverse));
    assert.ok(reverse.every((l,i)=>!i||l>=reverse[i-1]),JSON.stringify(reverse));
    await page.locator('#scrollSyncCheckbox').uncheck();
    const disabledTop=await top();
    await post({command:'syncScroll',mode:'cursor',line:0});
    await page.waitForTimeout(100);
    assert.equal(await top(),disabledTop);
    await waitActive(0,'h1');
    // Explicit reverse navigation remains available while auto-sync is disabled.
    await page.locator('#preview tr[data-line="'+row+'"] td').first().scrollIntoViewIfNeeded();
    const disabledClickTop=await top();
    await page.locator('#preview tr[data-line="'+row+'"] td').first().click();
    await waitActive(row,'tr');
    assert.equal((await sourceClicks()).at(-1).line,row);
    assert.equal(await top(),disabledClickTop);
    await page.locator('#scrollSyncCheckbox').check();
    await post({command:'syncScroll',mode:'cursor',line:0});
    await seen(0,'h1');
    await waitActive(0,'h1');
    console.log('PASS: reverse click navigation, precise row/paragraph, text selection and interactive exclusions');
    console.log('PASS: persistent cursor highlight, exact table row, dark/light, refresh, scroll-disabled mode');
    console.log('PASS: cursor/table/list anchors, code range, continuous scrolling, ownership, no echo, sync toggle');
    // Additional release-audit cases beyond the normal regression suite.
    const attackFixture=[
      '# Escaping <img src=x onerror="window.auditMarker=1"> </script>',
      '<svg onload="window.auditMarker=2"></svg> <iframe src="https://example.com"></iframe>',
      '[bad](javascript:alert(1)) [cmd](command:workbench.action.reloadWindow)',
      '![http](http://example.com/p.png) ![remote](https://example.com/example.png){width=100}',
      '![second](https://example.com/example.png){width=100}',
      '![third](https://example.com/example.png){width=100}',
      '',
      '```mermaid','---','config:','  securityLevel: loose','---','flowchart TD','A-->B','```',
      '```mermaid','%%{init: {"securityLevel":"loose"}}%%','flowchart TD','A-->B','```',
      '```mermaid','flowchart TD',' A["<img src=x onerror=window.auditMarker=3>"] --> B[Safe]',' click B "javascript:alert(1)"','```',
      '```','</code></pre><script>window.auditMarker=4</script>','```'
    ].join('\n');
    const hostile=parseMarkdown(attackFixture,document,testWebview);
    await post({command:'updatePreviewContent',html:hostile.html,toc:hostile.toc});
    await page.waitForFunction(()=>document.querySelectorAll('.mermaid-block').length===3 && document.querySelectorAll('.mermaid-block:not(.mermaid-block-loading)').length===3);
    assert.equal(await page.evaluate(()=>window.auditMarker),undefined);
    assert.equal(await page.locator('#preview iframe, #preview script, #preview [onerror], #preview [onload], #preview a[href^="command:"], #preview a[href^="javascript:"]').count(),0);
    assert.equal(await page.locator('#preview img[src^="http:"]').count(),0);
    assert.equal(await page.locator('.mermaid-block-error').count()>=2,true);
    console.log('PASS additional hostile markdown, disallowed protocols, unsafe Mermaid config, SVG/HTML/event markup');
    // Observe which image is selected by the real post-insertion handler.
    await page.evaluate(()=>{window.auditScrolled=[];const original=Element.prototype.scrollIntoView;Element.prototype.scrollIntoView=function(...a){ if(this.tagName==='IMG')window.auditScrolled.push(this.alt);return original.apply(this,a); };});
    const expectedId=await page.locator('#preview img[alt="remote"]').getAttribute('data-image-id');
    await post({command:'scrollToInsertedImage',line:3,imageId:expectedId});
    await page.waitForFunction(()=>window.auditScrolled.length>0);
    const chosen=await page.evaluate(()=>window.auditScrolled.at(-1));
    assert.equal(chosen,'remote','must scroll to exact inserted image, not the later image');
    const prior=await page.evaluate(()=>window.auditScrolled.length);
    await post({command:'scrollToInsertedImage',line:3,imageId:'a'.repeat(24),context:'f'.repeat(32)});
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(()=>window.auditScrolled.length),prior,'stale insert navigation must not affect current preview');
    // Network dialog belongs to the render that launched it.
    await page.locator('#imageMenu summary').click();
    await page.locator('#insertNetworkImageBtn').click();
    await page.locator('#networkImageUrl').fill('https://example.com/direct.png');
    const countBefore=await page.evaluate(()=>window.messages.filter(m=>m.command==='insertNetworkImage').length);
    await post({command:'updatePreviewContent',html:hostile.html,toc:hostile.toc});
    await page.locator('#networkImageDialog').waitFor({state:'hidden'});
    assert.equal(await page.evaluate(()=>window.messages.filter(m=>m.command==='insertNetworkImage').length),countBefore);
    console.log('PASS exact image navigation, stale context rejection, dialog invalidation');
    assert.deepEqual(errors,[]);
    console.log('PASS: Chromium real DOM, strict Mermaid flowchart + sequence diagram, blocked directive, injection, TOC, toolbar, viewer resize and zoom');
  } catch(e) {console.error(e); if(browser){ const pages=browser.contexts().flatMap(c=>c.pages()); if(pages[0])console.log(await pages[0].locator('#preview').innerText().catch(()=>''));}process.exitCode=1;}
  finally {if(browser)await browser.close();server.close();}
})();
