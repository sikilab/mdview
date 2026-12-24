const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),Module=require('node:module');
const root=path.resolve(__dirname,'..');const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'mdview-audit-'));
const uri=p=>({scheme:'file',fsPath:p,toString(){return p;}});
let chosen=[];const warnings=[];
const vscode={Uri:{file:uri,joinPath:(base,...parts)=>uri(path.join(base.fsPath,...parts))},workspace:{getWorkspaceFolder:()=>undefined},
 window:{showOpenDialog:async()=>chosen.map(uri),showWarningMessage:m=>warnings.push(m),showErrorMessage:m=>warnings.push(m),showInformationMessage:()=>{}}};
const f=path.join(root,'out/extension.js');const mod=new Module(f,module);mod.filename=f;mod.paths=module.paths;const req=mod.require.bind(mod);mod.require=n=>n==='vscode'?vscode:req(n);mod._compile(fs.readFileSync(f,'utf8')+'\nmodule.exports._test={insertImageFromFileAndGetMarkdown,parseMarkdown};',f);
const {insertImageFromFileAndGetMarkdown,parseMarkdown}=mod.exports._test;
(async()=>{
 try {
 const outside=path.join(tmp,'source.png');fs.copyFileSync(path.join(root,'icon.png'),outside);
 const dir=path.join(tmp,'doc');fs.mkdirSync(dir);const doc={uri:uri(path.join(dir,'test.md'))};
 chosen=[outside];const result=await insertImageFromFileAndGetMarkdown(doc);
 assert.ok(result.markdown.startsWith('![image](images/'));const relative=result.markdown.slice(9,-1);assert.deepEqual(fs.readFileSync(path.join(dir,relative)),fs.readFileSync(outside));
 chosen=[path.join(dir,relative)];const reuse=await insertImageFromFileAndGetMarkdown(doc);assert.equal(reuse.markdown,result.markdown);assert.equal(fs.readdirSync(path.join(dir,'images')).length,1);
 const badDir=path.join(tmp,'bad');fs.mkdirSync(badDir);fs.symlinkSync(dir,path.join(badDir,'images'),'dir');chosen=[outside];const denied=await insertImageFromFileAndGetMarkdown({uri:uri(path.join(badDir,'test.md'))});assert.equal(denied,null);assert.equal(fs.readdirSync(dir).length,1);
 console.log('PASS selected local image copy, reuse without duplication, reject symlink destination');
 for(const name of ['image (1).png','中 文.png','hash#1.png','percent%20.png','already%28escaped%29.png','a[b] .png']){
   const weird=path.join(dir,'images',name);fs.copyFileSync(outside,weird);chosen=[weird];
   const selected=await insertImageFromFileAndGetMarkdown(doc);
   assert.ok(selected&&selected.markdown);
   const parsed=parseMarkdown(selected.markdown,doc,{asWebviewUri:u=>u,cspSource:"'self'"});
   assert.ok(parsed.html.includes('<img src='),selected.markdown);
   assert.equal(require('../out/previewSecurity').resolveLocalImage(selected.markdown.slice(9,-1),dir,[dir]),weird);
 }
 console.log('PASS special filenames (spaces, parentheses, Chinese, hash, percent and brackets) round-trip without double encoding');
 } finally {fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
