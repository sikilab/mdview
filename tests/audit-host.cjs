const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const Module=require('node:module');
const root=path.resolve(__dirname,'..');
const uri=p=>({scheme:'file',fsPath:p,toString(){return p;}});
function makeDoc(n,txt){
 return {uri:uri(path.join(root,n)),languageId:'markdown',version:1,isClosed:false,text:txt,
 get lineCount(){return this.text.split('\n').length;},
 getText(range){return range?this.text.split('\n')[range.start.line].slice(range.start.character,range.end.character):this.text;},
 offsetAt(pos){return this.text.split('\n').slice(0,pos.line).reduce((n,l)=>n+l.length+1,0)+pos.character;},
 lineAt(line){return {text:this.text.split('\n')[line]};}};
}
class Range {constructor(a,b,c,d){this.start={line:a,character:b};this.end={line:c,character:d};}}
const messages=[];let open,active,changed,rawInbound,chooseFile;
const noop=()=>({dispose(){}});
function makeEditor(doc){
 return {document:doc,selection:{active:{line:0,character:0}},edits:0,revealRange(){},
 async edit(fn){let lines=doc.text.split('\n');fn({
 replace(range,replacement){const l=range.start.line;lines[l]=lines[l].slice(0,range.start.character)+replacement+lines[l].slice(range.end.character);},
 insert(pos,value){const l=pos.line;lines[l]=lines[l].slice(0,pos.character)+value+lines[l].slice(pos.character);}
 });doc.text=lines.join('\n');doc.version++;this.edits++;changed({document:doc});return true;}};
}
const marker='![image](https://example.com/image.png)';
const a=makeDoc('a.md',marker+'\n'+marker);
const b=makeDoc('b.md','B line\n'+marker);
const ea=makeEditor(a),eb=makeEditor(b);
const panel={webview:{cspSource:"'self'",asWebviewUri:u=>u.fsPath,postMessage:m=>messages.push(m),onDidReceiveMessage(fn){rawInbound=fn;}},onDidDispose:noop,reveal(){}};
const vscode={Uri:{file:uri,joinPath:(b,...p)=>uri(path.join(b.fsPath,...p))},workspace:{getWorkspaceFolder:()=>({uri:uri(root)}),onDidChangeTextDocument(fn){changed=fn;return noop();}},
 commands:{registerCommand(name,fn){if(name==='md-view.openPreview')open=fn;return noop();}},
 window:{activeTextEditor:ea,onDidChangeActiveTextEditor(fn){active=fn;return noop();},onDidChangeTextEditorSelection:noop,onDidChangeTextEditorVisibleRanges:noop,createWebviewPanel:()=>panel,showWarningMessage:()=>{},showInformationMessage:()=>{},showOpenDialog:()=>new Promise(resolve=>chooseFile=resolve)},
 Position:class{constructor(line,character){this.line=line;this.character=character;}},ViewColumn:{Beside:2},TextEditorSelectionChangeKind:{Mouse:2,Keyboard:1},TextEditorRevealType:{AtTop:2,InCenterIfOutsideViewport:1},Range,Selection:class{constructor(line,char){this.active={line,character:char};}}};
const f=path.join(root,'out/extension.js');const mod=new Module(f,module);mod.filename=f;mod.paths=module.paths;const req=mod.require.bind(mod);mod.require=n=>n==='vscode'?vscode:req(n);mod._compile(fs.readFileSync(f,'utf8'),f);
const ids=html=>Array.from(html.matchAll(/data-image-id="([a-f0-9]{24})"/g),m=>m[1]);const latest=()=>messages.filter(m=>m.command==='updatePreviewContent').at(-1).html;
const context=()=>messages.filter(m=>m.command==='updatePreviewContent').at(-1)?.context||panel.webview.html.match(/let previewContext = "([a-f0-9]+)"/)[1];
const inbound=m=>rawInbound({...m,context:m.context??context()});
(async()=>{
 mod.exports.activate({extensionUri:uri(root),subscriptions:[]});open();
 const [one,two]=ids(panel.webview.html);assert.ok(one&&two&&one!==two);
 await inbound({command:'resizeImage',id:two,width:160});
 assert.equal(a.text,marker+'\n'+marker+'{width=160}');assert.equal(ea.edits,1);
 await inbound({command:'resizeImage',id:one,width:199});assert.equal(ea.edits,1,'old id must not edit after document change');
 const fresh=ids(latest())[0];await inbound({command:'resizeImage',id:fresh,width:4097});assert.equal(ea.edits,1,'out of range width must be rejected');
 a.version++;await inbound({command:'resizeImage',id:fresh,width:180});assert.equal(ea.edits,1,'unrefreshed document version must reject edits');
 const aId=ids(latest())[0], oldContext=context();vscode.window.activeTextEditor=eb;active(eb);
 await inbound({command:'resizeImage',id:aId,width:180});assert.equal(eb.edits,0,'different doc must reject old id');
 console.log('PASS actual host handler: exact duplicate-image edit, stale snapshot, invalid width, changed version, cross-document rejection');
 const bId=ids(latest())[0];await inbound({command:'resizeImage',id:bId,width:220});assert.equal(b.text,'B line\n'+marker+'{width=220}');
 await inbound({command:'insertNetworkImage',url:'javascript:alert(1)'});assert.equal(eb.edits,1,'unsafe URL must be rejected');
 console.log('PASS actual host handler: safe current resize and invalid network scheme');
 // A late edit or navigation from a previous rendering cannot act on the current document.
 eb.selection.active={line:0,character:0};
 await inbound({command:'insertNetworkImage',url:'https://example.com/late.png',context:oldContext});
 await rawInbound({command:'insertNetworkImage',url:'https://example.com/no-context.png'});
 assert.equal(eb.edits,1);
 await inbound({command:'scrollToLine',line:1,context:oldContext});
 assert.equal(eb.selection.active.line,0);
 const before=context();
 await inbound({command:'insertNetworkImage',url:'https://example.com/current.png'});
 assert.ok(b.text.startsWith('![image](<https://example.com/current.png>)'));
 const after=messages.filter(m=>m.command==='scrollToInsertedImage').at(-1);
 assert.equal(after.line,0); assert.ok(after.imageId); assert.equal(after.context,context());
 assert.notEqual(after.context,before);
 assert.equal(after.imageId,ids(latest())[0],'exact inserted image id');
 // A pending file chooser is cancelled if the cursor or document changes while it is open.
 const pending=inbound({command:'insertImageFromFileAtCursor'});
 eb.selection.active={line:1,character:0};
 chooseFile([uri(path.join(root,'icon.png'))]);
 await pending;assert.equal(eb.edits,2,'cursor changed during file chooser');
 const pending2=inbound({command:'insertImageFromFileAtCursor'});
 vscode.window.activeTextEditor=ea;active(ea);
 chooseFile([uri(path.join(root,'icon.png'))]);await pending2;
 assert.equal(ea.edits,1);assert.equal(eb.edits,2);
 console.log('PASS late/missing context, stale navigation, exact inserted image id, async chooser cursor/document cancellation');

})().catch(e=>{console.error(e);process.exitCode=1;});
