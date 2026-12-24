const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const root = path.resolve(__dirname,'..');
const uri=p=>({fsPath:p,scheme:'file',toString(){return p;}});
const doc={uri:uri(path.join(root,'test.md')),languageId:'markdown',version:1,lineCount:200,getText:()=>Array.from({length:200},(_,i)=>'line '+i).join('\n')};
const editor={document:doc,selection:{active:{line:10}},revealRange(range){ this.revealed=range.start.line; visible({textEditor:this,visibleRanges:[{start:{line:this.revealed}}]}); }};
const messages=[];let selection,visible,active,changed,rawInbound,open;
const noop=()=>({dispose(){}});
const panel={webview:{cspSource:"'self'",asWebviewUri:u=>u.fsPath,postMessage:m=>messages.push(m),onDidReceiveMessage(fn){rawInbound=fn;}},onDidDispose:noop,reveal(){}};
const vscode={Uri:{file:uri,joinPath:(base,...parts)=>uri(path.join(base.fsPath,...parts))},
 commands:{registerCommand(name,fn){if(name==='md-view.openPreview')open=fn;return noop();}},
 workspace:{getWorkspaceFolder:()=>({uri:uri(root)}),onDidChangeTextDocument(fn){changed=fn;return noop();}},
 window:{activeTextEditor:editor,onDidChangeActiveTextEditor(fn){active=fn;return noop();},onDidChangeTextEditorSelection(fn){selection=fn;return noop();},onDidChangeTextEditorVisibleRanges(fn){visible=fn;return noop();},createWebviewPanel:()=>panel},
 ViewColumn:{Beside:2},TextEditorSelectionChangeKind:{Mouse:2,Keyboard:1},TextEditorRevealType:{AtTop:2,InCenterIfOutsideViewport:1},Range:class{constructor(line){this.start={line};}}, Selection:class{constructor(line){this.active={line};}}};
const file=path.join(root,'out/extension.js');const mod=new Module(file,module);mod.filename=file;mod.paths=module.paths;const req=mod.require.bind(mod);mod.require=n=>n==='vscode'?vscode:req(n);mod._compile(fs.readFileSync(file,'utf8'),file);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const context=()=>messages.filter(m=>m.command==='updatePreviewContent').at(-1)?.context||panel.webview.html.match(/let previewContext = "([a-f0-9]+)"/)[1];
const inbound=m=>rawInbound({...m,context:context()});
const moves=()=>messages.filter(m=>m.command==='syncScroll').map(({context,...m})=>m);
(async()=>{
 mod.exports.activate({extensionUri:uri(root),subscriptions:[]});open();
 assert.ok(panel.webview.html.includes("requestedAnchor = { line: 10"));
 // Selection without a visible-range event (the screenshot case).
 editor.selection.active.line=33;selection({textEditor:editor,kind:2});
 assert.deepEqual(moves().at(-1),{command:'syncScroll',line:33,mode:'cursor'});
 visible({textEditor:editor,visibleRanges:[{start:{line:21}}]});
 await sleep(120);assert.equal(moves().length,1);
 // Continuous wheel events produce intermediate sync updates instead of waiting for stop.
 for(let line=40;line<50;line++){visible({textEditor:editor,visibleRanges:[{start:{line}}]});await sleep(14);}
 await sleep(40);assert.ok(moves().length>=4);assert.equal(moves().at(-1).line,49);
 const before=moves().length;
 await inbound({command:'setScrollSyncSource',source:'preview'});
 await inbound({command:'scrollEditorToLine',line:80});
 assert.equal(editor.revealed,80);await sleep(130);assert.equal(moves().length,before);
 // Focus back to same editor should not rerender or snap.
 active(editor);assert.equal(messages.filter(m=>m.command==='updatePreviewContent').length,0);
 editor.selection.active.line=90;selection({textEditor:editor,kind:1});
 assert.deepEqual(moves().at(-1),{command:'syncScroll',line:90,mode:'cursor'});
 await inbound({command:'setScrollSync',enabled:false});editor.selection.active.line=100;selection({textEditor:editor,kind:2});
 assert.deepEqual(moves().at(-1),{command:'syncScroll',line:100,mode:'cursor'});
 // With scrolling disabled, cursor messages still support highlighting without scrolling.
 const disabledCount=moves().length;
 visible({textEditor:editor,visibleRanges:[{start:{line:70}}]});await sleep(50);
 assert.equal(moves().length,disabledCount);
 await inbound({command:'setScrollSync',enabled:true});assert.equal(moves().at(-1).line,100);
 changed({document:doc});assert.equal(messages.filter(m=>m.command==='updatePreviewContent').at(-1).cursorLine,100);
 // The webview can have focus (no active text editor) while its remembered editor
 // is navigated. Explicit clicks still work with automatic scrolling disabled.
 vscode.window.activeTextEditor=undefined;
 await inbound({command:'setScrollSync',enabled:false});
 await inbound({command:'scrollToLine',line:137});
 assert.equal(editor.revealed,137);assert.equal(editor.selection.active.line,137);
 await inbound({command:'scrollToLine',line:99999});assert.equal(editor.selection.active.line,137);
 const afterClick=moves().length;
 selection({textEditor:editor,kind:undefined});
 await sleep(130);assert.equal(moves().length,afterClick);
 console.log('PASS: reverse click updates remembered editor selection without focus or sync feedback');
 console.log('PASS: mocked extension host selection, throttling, feedback prevention, same-editor focus, toggle');
})().catch(e=>{console.error(e);process.exitCode=1;});
