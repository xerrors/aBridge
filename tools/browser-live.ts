/** Opt-in real browser acceptance. Uses ego-browser and owned local pages only. */
import { build } from "esbuild";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { browserTasks } from "./fixtures/browser-tasks.js";

const root = resolve(import.meta.dirname, "..");
await mkdir(join(root, ".local"), { recursive: true });
const temporary = await mkdtemp(join(root, ".local/browser-live-"));
const fixture = await browserTasks();
try {
  for (const [name, entry] of [
    ["bridge", "apps/browser/src/bridge.ts"],
    ["runtime", "apps/server/src/browser-runtime.ts"],
  ]) {
    await build({
      entryPoints: [join(root, entry)],
      outfile: join(temporary, name + ".mjs"),
      bundle: true,
      packages: "external",
      platform: "node",
      format: "esm",
      plugins: [
        {
          name: "protocol",
          setup(b) {
            b.onResolve({ filter: /^@abridge\/protocol$/ }, () => ({
              path: join(root, "packages/protocol/src/index.ts"),
            }));
          },
        },
      ],
    });
  }
  const script = `
const {BrowserBridge}=await import(${JSON.stringify(join(temporary, "bridge.mjs"))});
const {BrowserRuntime}=await import(${JSON.stringify(join(temporary, "runtime.mjs"))});
const assert=(await import('node:assert/strict')).default;
const task=await taskSpace('aBridge browser execution acceptance');
console.log(JSON.stringify({taskSpaceId:task.spaceId}));
const pages=new Map(),tabMetadata=new Map(),dialogTabs=new Set();
let next=1;let initialPage=(await task.pages())[0];
const event=()=>({listeners:[],addListener(f){this.listeners.push(f)},removeListener(f){this.listeners=this.listeners.filter(x=>x!==f)},emit(...a){for(const f of this.listeners)f(...a)}});
const updates=event(),removed=event(),cdpEvents=event();
// Ego buffers debugger events. Deliver committed navigations before reporting a completed update.
async function drain(tabId){for(const e of await pages.get(tabId).events()){
 if(e.method==='Page.javascriptDialogOpening')dialogTabs.add(tabId);
 if(e.method==='Page.javascriptDialogClosed')dialogTabs.delete(tabId);
 cdpEvents.emit({tabId},e.method,e.params);
}}
const chrome={tabs:{onUpdated:updates,onRemoved:removed,
async create({url}){const id=next++,p=initialPage??await task.newPage();initialPage=undefined;pages.set(id,p);await p.goto(url);return {id,url,status:'complete'}},
async get(id){const p=pages.get(id);if(!p)throw Error('Missing tab');if(dialogTabs.has(id)&&tabMetadata.has(id))return tabMetadata.get(id);
 const {url,title}=await p.info();const meta={id,url,title,status:'complete'};tabMetadata.set(id,meta);return meta},
async update(id,{url}){updates.emit(id,{status:'loading',url});await pages.get(id).goto(url);await drain(id);return this.get(id)},
async remove(id){await pages.get(id).close();pages.delete(id);tabMetadata.delete(id);dialogTabs.delete(id);removed.emit(id)}},
debugger:{onDetach:event(),onEvent:cdpEvents,async attach(){},async detach(){},async sendCommand({tabId},method,params){const result=await pages.get(tabId).cdp(method,params);await drain(tabId);return result}}};
const bridge=new BrowserBridge(chrome),runtime=new BrowserRuntime();const keepAlive=setInterval(()=>{},1000);
let request=0;async function call(method,params={}){const r=await bridge.dispatch({id:'live-'+(++request),method,session_id:'live',params});if(r.error)throw Object.assign(Error(r.error.message),{code:r.error.code});return r.result}
try {
 await call('open',{url:${JSON.stringify(fixture.url)}});
 const draft=await call('observe',{selector:'#draft'});
 assert.equal(draft.elements.find(e=>e.name==='Draft URL')?.value,'');
 assert.equal(draft.elements.find(e=>e.name==='Draft password')?.value,undefined);
 assert.notEqual(draft.elements.find(e=>e.name==='Draft name')?.value,'');
 console.log('PASS known blank fields and protected or populated values');
 for (const [method,params] of [['observe',{}],['read',{mode:'fields'}]]) {
   await assert.rejects(call(method,{...params,selector:'#name,#qty'}),error=>
     error.code==='target_not_unique' && error.message.includes('"#name"') && error.message.includes('"#qty"'));
 }
 assert.equal((await call('read',{mode:'fields',selector:'#name'})).fields[0].id,'name');
 await assert.rejects(call('locate_act',{selector:'#city',action:{type:'select',values:['Beijing']}}),
   error=>error.code==='invalid_action' && error.message.includes('value="bj"'));
 assert.equal((await call('read',{mode:'fields',selector:'#city'})).fields[0].selected_options[0].value,'sh');
 console.log('PASS unique scope hints and native select refusal without mutation');
 const result=await runtime.run('live',
  "for(let i=0;i<3;i++){await page.locator('#name').fill('Item '+i);await page.locator('#qty').fill(String(i+1));await page.locator('#city').select(['bj']);await page.locator('#save').click();await page.wait({selector:'#status',text:'Saved '+(i+1)});}state.count=3;return await page.evaluate('window.rows');",
  call,new AbortController().signal);
 assert.equal(result.value.length,3);assert.equal(result.value[2].name,'Item 2');assert.ok(result.value.every(r=>r.trusted));
 console.log('PASS batch form loop: 3 native trusted submissions');
 const fields=await runtime.run('live',${JSON.stringify("await page.locator('#number').fill('456');await page.locator('#email').fill('new@example.com');await page.locator('#name').fill('');return await page.evaluate(()=>({number:document.getElementById('number').value,email:document.getElementById('email').value,name:document.getElementById('name').value}));")},call,new AbortController().signal);assert.deepEqual(fields.value,{number:'456',email:'new@example.com',name:''});console.log('PASS number/email replacement and empty fill');
 const state=await runtime.run('live','return state.count;',call,new AbortController().signal);assert.equal(state.value,3);console.log('PASS persistent state');
 await call('locate_act',{selector:'#later',action:{type:'click'}});await call('wait',{selector:'#ready',state:'visible',timeout_ms:3000});console.log('PASS delayed condition wait');
 const first=await call('read',{selector:'#long',limit:1000});let content=first.text,offset=first.next_offset;while(offset!==null){const p=await call('read',{snapshot_id:first.snapshot_id,offset,limit:1000});content+=p.text;offset=p.next_offset}assert.equal(content,'Long page content. '.repeat(1200));console.log('PASS long text snapshot pagination');
 const table=await call('read',{selector:'#table',mode:'tables'});assert.equal(table.rows.length,3);assert.equal(table.rows[1].cells[0].text,'Apple');console.log('PASS structured table extraction');
 await call('locate_act',{selector:'#name',action:{type:'fill',text:'replace'}});await call('locate_act',{selector:'#name',action:{type:'press',key:'End'}});await call('locate_act',{selector:'#name',action:{type:'press',key:'Backspace'}});const typed=await call('evaluate',{expression:"document.getElementById('name').value"});assert.equal(typed.value,'replac');console.log('PASS keyboard editing');
 await call('locate_act',{selector:'#scroll',action:{type:'scroll',delta_y:250}});await call('wait',{selector:'#scroll',state:'visible'});const scrolled=await call('evaluate',{expression:"new Promise(resolve=>{const deadline=Date.now()+1500;const poll=()=>{const value=document.getElementById('scroll').scrollTop;if(value>0||Date.now()>deadline)resolve(value);else setTimeout(poll,20)};poll()})"});assert.ok(scrolled.value>0);console.log('PASS scroll');
 const frame=await runtime.run('live',${JSON.stringify("await page.frameLocator('#frame').locator('#framed').fill('Frame value');return await page.frameLocator('#frame').evaluate(() => ({value:document.getElementById('framed').value,trusted:window.trusted}));")},call,new AbortController().signal);assert.equal(frame.value.value,'Frame value');assert.equal(frame.value.trusted,true);console.log('PASS same-origin iframe trusted input');
 const csp=await runtime.run('live',${JSON.stringify("await page.frameLocator('#csp-frame').locator('#locked').fill('CSP fill');await page.frameLocator('#csp-frame').wait({selector:'#locked',state:'value',value:'CSP fill'});const text=await page.frameLocator('#csp-frame').read({selector:'#frame-text'});const realm=await page.frameLocator('#csp-frame').evaluate(function(){return this===window && document.querySelector('#locked').value==='CSP fill'});return {text:text.text,realm};")},call,new AbortController().signal);assert.equal(csp.value.text,'Strict frame content');assert.equal(csp.value.realm,true);console.log('PASS CSP iframe read/wait/input and correct realm');
 const multi=await call('observe',{query:['Orchid','Violet']});assert.match(multi.text,/Orchid alpha marker/);assert.match(multi.text,/Violet beta marker/);assert.equal(multi.elements.filter(e=>e.name.includes('Orchid Violet')).length,1);assert.equal(multi.elements.find(e=>e.name.includes('Violet destination')).target,'_blank');const absent=await call('observe',{query:['not-a-real-match']});assert.equal(absent.elements.length,0);assert.doesNotMatch(absent.text,/Orchid alpha marker/);console.log('PASS multi-query OR, deduplication, no match, link target');
 const labelled=await call('observe',{query:'点赞'});assert.ok(labelled.elements.some(e=>e.name.includes('点赞')));console.log('PASS title-labelled generic control observation');
 const held=await runtime.run('live',"await page.locator('#like').click({hold_ms:250});await page.sleep(20);return await page.evaluate(()=>window.hold);",call,new AbortController().signal);assert.equal(held.value.trusted,true);assert.ok(held.value.ms>=230);console.log('PASS native trusted long press and explicit sleep');
 const run=async code=> (await runtime.run('live',code,call,new AbortController().signal));
 await run("globalThis.prices=async target=>(await sdk.extractTable(target,{selector:'#table'})).rows.map(row=>Number(row.Price));");
 const sample=await run("const result=await sdk.inspect(page,{selector:'#table',include:['text','ax']});display(await page.screenshot({selector:'#table'}));return {prices:await prices(page),sample:result.items[0].text,local:result.observation.text,controls:result.observation.elements.map(e=>e.name)};");
 assert.deepEqual(sample.value.prices,[12,15]);assert.match(sample.value.sample,/Apple/);assert.match(sample.value.local,/Apple/);assert.doesNotMatch(sample.value.local,/Orchid/);assert.ok(sample.value.controls.includes("Apple"));assert.ok(!sample.value.controls.includes("Save"));assert.ok(sample.images[0].image_base64.length>100);
 console.log('PASS persistent helper, local AX, table projection and screenshot');
 const dom=await run("const {root}=await page.cdp.send('DOM.getDocument',{depth:0});return await page.cdp.send('DOM.querySelector',{nodeId:root.nodeId,selector:'#table'});");
 assert.ok(dom.value.nodeId>0);
 await run("globalThis.watch=await page.network.watch({url:'*/state'});await page.evaluate(async()=>{await fetch('/state')});");
 const events=await run("const data=await watch.read();await watch.close();return data;");
 assert.equal(events.value.events[0]?.status,200,JSON.stringify(events));console.log('PASS CDP query and network watch across calls');
 const child=await run("globalThis.child=await browser.newPage((await page.info()).url);return (await browser.pages()).length;");
 assert.equal(child.value,2);const childData=await run("const values=await prices(child);await child.close();return {values,count:(await browser.pages()).length};");
 assert.deepEqual(childData.value,{values:[12,15],count:1});console.log('PASS child page and main page isolation');
 const nav=await run("const receipt=await page.goto((await page.info()).url);return {snapshot:'observation_id' in receipt,prices:await prices(page)};");
 assert.deepEqual(nav.value,{snapshot:false,prices:[12,15]});console.log('PASS navigation without a full observation');
 await run("await page.evaluate(() => { setTimeout(() => { confirm('Leave the draft?'); }, 50); });");
 const until=Date.now()+2000;let dialog;
 while(!dialog && Date.now()<until){
   await new Promise(resolve=>setTimeout(resolve,50));
   await drain(1);dialog=(await call('state')).dialog;
 }
 assert.equal(dialog?.type,'confirm');
 assert.equal(dialog?.message,'Leave the draft?');
 assert.equal((await call('close')).closed,true);
 assert.equal(pages.has(1),false);
 console.log('PASS task state and session closure with a dialog open');
 await bridge.stop();await runtime.closeAll();clearInterval(keepAlive);console.log('ALL LIVE TASKS PASSED');
}catch(error){await bridge.stop();await runtime.closeAll();clearInterval(keepAlive);console.log('LIVE FAILURE '+error.stack);throw error}
`;
  let taskSpaceId: number | undefined;
  const status = await new Promise<number>((resolve, reject) => {
    const child = spawn("ego-browser", ["nodejs"], { stdio: ["pipe", "pipe", "inherit"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      output += chunk.toString();
      const match = output.match(/"taskSpaceId":(\d+)/);
      if (match) taskSpaceId = Number(match[1]);
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
    child.stdin.end(script);
  });
  process.exitCode = status;
  if (taskSpaceId !== undefined) {
    await new Promise<void>((resolve, reject) => {
      const cleanup = spawn("ego-browser", ["nodejs"], { stdio: ["pipe", "inherit", "inherit"] });
      cleanup.on("error", reject);
      cleanup.on("exit", (code) => (code === 0 ? resolve() : reject(Error("Browser task cleanup failed"))));
      cleanup.stdin.end(`const task=await taskSpace(${taskSpaceId});await task.finish({keep:[]});`);
    });
  }
  if (!status && fixture.submissions.length !== 3) throw Error("Expected three server-confirmed submissions");
} finally {
  await fixture.close();
  await rm(temporary, { recursive: true, force: true });
}
