const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..');
const source=fs.readFileSync(path.join(root,'src/content.js'),'utf8');

class FakeElement{
 constructor(tag='div',text=''){
  this.tagName=tag.toUpperCase();this.nodeName=this.tagName;
  this.children=[];this.parentElement=null;this.className='';
  this.attrs={};this.innerText=text;this.textContent=text;this.isControl=false;
  this.value='';this.checked=false;this.isConnected=true;this.events=[];
  this.closestMatches=[];
 }
 getAttribute(k){return this.attrs[k]??null;}
 setAttribute(k,v){this.attrs[k]=String(v);}
 closest(sel){const hit=this.closestMatches.find(([s])=>s===sel);return hit?hit[1]:null;}
 matches(){return false;}
 contains(){return false;}
 querySelector(){return null;}
 querySelectorAll(){return [];}
 append(child){child.parentElement=this;this.children.push(child);return child;}
 remove(){const i=this.parentElement?.children.indexOf(this)??-1;if(i>=0)this.parentElement.children.splice(i,1);this.isConnected=false;}
 focus(){}
 dispatchEvent(ev){this.events.push(ev);return true;}
 getBoundingClientRect(){return {width:10,height:10};}
}

function harness(overrides={}){
 const window=overrides.window||{};
 const element=()=>({appendChild(){},setAttribute(){},getAttribute:()=>null,querySelector:()=>null,querySelectorAll:()=>[],addEventListener(){},style:{},classList:{add(){},remove(){},toggle(){}},hidden:true});
 const document=overrides.document||{
  getElementById:()=>null,
  querySelector:()=>null,
  querySelectorAll:()=>[],
  createElement:element,
  documentElement:{appendChild(){}},
  title:'fixture',
  activeElement:null,
  body:new FakeElement('body')
 };
 const listeners=[];
 const context={
  window,
  Set,Map,WeakMap,
  document,
  location:{href:'https://example.com/apply',hostname:'example.com'},
  chrome:{runtime:{onMessage:{addListener(fn){listeners.push(fn);},removeListener(){}}}},
  CSS:{escape:(v)=>String(v)},
  Node:{ELEMENT_NODE:1},
  Element:FakeElement,
  HTMLInputElement:function(){},
  HTMLTextAreaElement:function(){},
  HTMLSelectElement:function(){},
  HTMLButtonElement:function(){},
  KeyboardEvent:function(){},
  MouseEvent:function(){},
  Event:function(){},
  setTimeout,clearTimeout,setInterval,clearInterval,console
 };
 vm.runInNewContext(source,context);
 return {internals:window.__OJAF_AUTOFILL_INTERNALS__,send:(message,sendResponse=(r)=>r)=>listeners[listeners.length-1](message,{},sendResponse)};
}

const el=(tag='input')=>new FakeElement(tag);
const host=(tag='div')=>new FakeElement(tag);

// ---------- bundle & module-boundary invariants ----------

test('bundled content script is a single self-contained script',()=>{
 assert.match(source,/window\.__OJAF_AUTOFILL_INTERNALS__\s*=/);
 assert.match(source,/window\.__OJAF_AUTOFILL_VERSION__\s*=/);
 assert.equal(/^\s*import\s+[\w{*]/m.test(source),false,'bundle must not contain ESM imports');
 assert.equal(/^\s*export\s+\{/m.test(source),false,'bundle must not contain ESM exports');
});

test('content module tree exists with kernel/ui/state layout',()=>{
 const expected=[
  'src/content/index.js','src/content/state.js',
  'src/content/kernel/constants.js','src/content/kernel/adapters.js','src/content/kernel/scan.js',
  'src/content/kernel/match.js','src/content/kernel/plan.js','src/content/kernel/fill.js',
  'src/content/kernel/journal.js','src/content/kernel/preview.js','src/content/kernel/repeatGroups.js',
  'src/content/kernel/data/labels.js','src/content/kernel/writers/index.js','src/content/kernel/writers/native.js',
  'src/content/kernel/writers/antd.js','src/content/kernel/writers/element.js','src/content/kernel/writers/arco.js',
  'src/content/kernel/writers/tdesign.js','src/content/kernel/writers/ud.js','src/content/kernel/writers/common.js',
  'src/content/kernel/writers/framework.js',
  'src/content/ui/styles.css','src/content/ui/styles.js','src/content/ui/marks.js',
  'src/content/ui/floatingStatus.js','src/content/ui/profilePanel.js'
 ];
 for(const rel of expected){
  assert.ok(fs.existsSync(path.join(root,rel)),`missing module ${rel}`);
 }
});

// ---------- Stage 5: no upstream update-check / github api ----------

test('no api.github.com residual anywhere in extension',()=>{
 const targets=[];
 const walk=(dir)=>{for(const e of fs.readdirSync(dir,{withFileTypes:true})){
  if(e.name==='node_modules')continue;
  const p=path.join(dir,e.name);
  if(e.isDirectory())walk(p);else targets.push(p);
 }};
 walk(path.join(root,'src'));
 targets.push(path.join(root,'manifest.json'));
 for(const file of targets){
  const text=fs.readFileSync(file,'utf8');
  assert.equal(/api\.github\.com/.test(text),false,`${path.basename(file)} still references api.github.com`);
  assert.equal(/OJAF_(GET_UPDATE_STATUS|CHECK_FOR_UPDATE|OPEN_UPDATE_PAGE)/.test(text),false,`${path.basename(file)} still routes update messages`);
 }
 const manifest=JSON.parse(fs.readFileSync(path.join(root,'manifest.json'),'utf8'));
 assert.deepEqual(manifest.host_permissions,[]);
 assert.equal(manifest.permissions.includes('alarms'),false);
});

test('no form auto-submit anywhere in extension',()=>{
 const targets=[];
 const walk=(dir)=>{for(const e of fs.readdirSync(dir,{withFileTypes:true})){
  const p=path.join(dir,e.name);
  if(e.isDirectory())walk(p);else if(/\.js$/.test(e.name))targets.push(p);
 }};
 walk(path.join(root,'src'));
 for(const file of targets){
  const text=fs.readFileSync(file,'utf8');
  assert.equal(/\.submit\s*\(|requestSubmit/.test(text),false,`${path.basename(file)} contains a submit call`);
 }
});

// ---------- writer registry contract ----------

test('writer registry exposes the frozen contract and order',()=>{
 const {internals}=harness();
 assert.ok(Array.isArray(internals.WRITERS));
 const ids=internals.WRITERS.map((writer)=>writer.id);
 for(const id of ['antd','element','arco','tdesign','ud','native']){
  assert.ok(ids.includes(id),`missing writer ${id}`);
 }
 assert.equal(ids[ids.length-1],'native','native must be the terminal fallback');
 for(const writer of internals.WRITERS){
  for(const fn of ['detect','write','readback','validate','closeOverlay']){
   assert.equal(typeof writer[fn],'function',`writer ${writer.id} missing ${fn}`);
  }
 }
});

test('detectFrameworkWriter claims the right component family',()=>{
 const {internals}=harness();
 const cases=[
  [['.ant-select'],'antd'],
  [['.el-select,.el-select-v2'],'element'],
  [['.arco-select'],'arco'],
  [['.t-select'],'tdesign'],
  [[".ud-select,[class*='ud-select']"],'ud']
 ];
 for(const [selectors,expected] of cases){
  const control=el();
  const hostEl=host();
  control.closestMatches=selectors.map((selector)=>[selector,hostEl]);
  const detected=internals.detectFrameworkWriter(control);
  assert.equal(detected?.writer?.id,expected,`${selectors[0]} should map to ${expected}`);
 }
 assert.equal(internals.detectFrameworkWriter(el()),null,'plain control must stay native');
});

// ---------- journal / undo ----------

function journaledInput(internals,{value='原值',fieldId='f1',candidateId='c1'}={}){
 const journal=internals.createAutofillJournal(7);
 const element=el();
 element.value=value;
 const candidate={id:candidateId,fieldLabel:'姓名',field:{fieldId}};
 const entry=internals.snapshotJournalEntry(journal,candidate,element);
 internals.recordJournalResult(entry,{ok:true},element);
 return {journal,element,entry};
}

test('journal snapshot + undo restores the previous value and marks undone',async()=>{
 const {internals}=harness();
 const {journal,element,entry}=journaledInput(internals,{});
 assert.equal(entry.previousValue,'原值');
 element.value='已写入值';
 const result=await internals.undoAutofillJournal(journal,{});
 assert.equal(result.restored,1);
 assert.equal(result.skipped,0);
 assert.equal(element.value,'原值');
 assert.equal(entry.undone,true);
});

test('undo scoped by fieldIds only restores matching entries',async()=>{
 const {internals}=harness();
 const journal=internals.createAutofillJournal(9);
 const mk=(fieldId,value)=>{
  const element=el();element.value=value;
  const entry=internals.snapshotJournalEntry(journal,{id:`c_${fieldId}`,fieldLabel:fieldId,field:{fieldId}},element);
  internals.recordJournalResult(entry,{ok:true},element);
  return element;
 };
 const e1=mk('f1','旧1');const e2=mk('f2','旧2');
 e1.value='新1';e2.value='新2';
 const scoped=await internals.undoAutofillJournal(journal,{fieldIds:['f2']});
 assert.equal(scoped.restored,1);
 assert.equal(e1.value,'新1','f1 must keep the applied value');
 assert.equal(e2.value,'旧2');
 const rest=await internals.undoAutofillJournal(journal,{});
 assert.equal(rest.restored,1);
 assert.equal(e1.value,'旧1');
});

test('undo skips failed writes and detached elements',async()=>{
 const {internals}=harness();
 const journal=internals.createAutofillJournal(11);
 const okEl=el();okEl.value='旧';
 const okEntry=internals.snapshotJournalEntry(journal,{id:'ok',field:{fieldId:'ok'}},okEl);
 internals.recordJournalResult(okEntry,{ok:true},okEl);
 const failEl=el();failEl.value='旧';
 const failEntry=internals.snapshotJournalEntry(journal,{id:'bad',field:{fieldId:'bad'}},failEl);
 internals.recordJournalResult(failEntry,{ok:false,reason:'x'},failEl);
 okEl.value='新';failEl.value='新';
 okEl.isConnected=false;
 const result=await internals.undoAutofillJournal(journal,{});
 assert.equal(result.restored,0,'detached element cannot be restored');
 assert.equal(result.skipped,1);
 assert.equal(failEl.value,'新','failed write is not in the undo set');
 assert.match(result.notes[0],/元素已失效/);
});

// ---------- preview gate ----------

test('confirm without a pending preview is refused',async()=>{
 const {internals}=harness();
 assert.equal(internals.getPendingAutofillPreview(),null);
 const result=await internals.confirmAutofillPreview();
 assert.equal(result.ok,false);
 assert.equal(result.reason,'no pending preview');
});

test('buildAutofillPreview exposes per-field view model',()=>{
 const {internals}=harness();
 const plan={
  candidates:[
   {id:'c1',field:{fieldId:'f1'},fieldLabel:'姓名',value:'张三',writeMode:'text'},
   {id:'c2',field:{fieldId:'f2'},fieldLabel:'学历',value:'本科',writeMode:'choice',warning:'低置信度'}
  ],
  autoFillIds:['c1'],
  unmatchedBlocks:[{label:'工作经历 2'}]
 };
 const preview=internals.buildAutofillPreview(plan,new Set(plan.autoFillIds));
 assert.equal(preview.fields.length,2);
 assert.equal(preview.fields[0].willFill,true);
 assert.equal(preview.fields[0].label,'姓名');
 assert.equal(preview.fields[1].willFill,false);
 assert.equal(preview.counts.willFill,1);
 assert.deepEqual(preview.unmatchedBlocks,['工作经历 2']);
});

test('OJAF_CONFIRM_AUTOFILL message without pending preview is refused end-to-end',async()=>{
 const {send}=harness();
 const response=await new Promise((resolve)=>send({type:'OJAF_CONFIRM_AUTOFILL'},resolve));
 assert.equal(response.ok,true);
 assert.equal(response.data.ok,false);
 assert.equal(response.data.reason,'no pending preview');
});

test('new internals exports keep the original keys intact',()=>{
 const {internals}=harness();
 const original=[
  'normalizeText','buildProfileEntries','buildAutofillPlan','applyAutofillPlan',
  'fillElementSmart','fillAntdSelect','fillFrameworkDateField','expandMissingRepeatBlocks',
  'collectUnmatchedRepeatBlocks','scoreAutofillCandidate','getOrCreateRepeatGroupId'
 ];
 for(const key of original){
  assert.equal(typeof internals[key],'function',`original export ${key} missing`);
 }
 for(const key of ['runAutofillPreview','confirmAutofillPreview','undoAutofill','detectFrameworkWriter','WRITERS','createAutofillJournal','undoAutofillJournal']){
  assert.ok(internals[key]!=null,`new export ${key} missing`);
 }
});
