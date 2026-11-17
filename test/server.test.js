const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'); const os=require('node:os'); const path=require('node:path');
const PORT='3039', base='http://127.0.0.1:'+PORT;
const auth='Basic '+Buffer.from('admin-teste:senha-teste').toString('base64');
let child, dir;
async function start(){child=spawn(process.execPath,['src/server.js'],{env:{...process.env,PORT,LOCAL_DATA_DIR:dir,LOCAL_TICK_MS:'25',ADMIN_USERNAME:'admin-teste',ADMIN_PASSWORD:'senha-teste',META_APP_SECRET:'segredo-de-teste'},stdio:['ignore','pipe','pipe']});await new Promise((resolve,reject)=>{child.stdout.on('data',d=>{if(d.toString().includes('Disparador local:'))resolve();});child.on('error',reject);child.on('exit',c=>reject(new Error('Servidor saiu: '+c)));});}
async function stop(){if(child?.exitCode===null)await new Promise(r=>{child.once('exit',r);child.kill('SIGTERM');});}
test.before(async()=>{dir=fs.mkdtempSync(path.join(os.tmpdir(),'disparador-test-'));await start();});
test.after(async()=>{await stop();fs.rmSync(dir,{recursive:true,force:true});});
test('/health responde 200 sem login',async()=>{const r=await fetch(base+'/health');assert.equal(r.status,200);assert.deepEqual(await r.json(),{status:'ok'});});
test('POST /webhook sem assinatura responde 403',async()=>{const r=await fetch(base+'/webhook',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({object:'whatsapp_business_account',entry:[]})});assert.equal(r.status,403);});
test('fluxo: proteção, importação, opt-out, idempotência, simulação e persistência',async()=>{
 let csrf;
 async function call(route,body,headers={}){const r=await fetch(base+'/api/'+route,{method:body?'POST':'GET',headers:{'content-type':'application/json','authorization':auth,'x-local-csrf':csrf||'',...headers},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,data:await r.json()};}
 assert.equal((await fetch(base+'/api/state')).status,401);
 csrf=(await call('state')).data.csrf;
 assert.equal((await call('contacts/import',{csv:'nome,telefone\nTeste,21999990000'},{'x-local-csrf':'errado'})).status,403);
 assert.equal((await call('contacts/import',{csv:'nome,telefone\nTeste,21999990000\nTeste,21999990000\nOutro,21999990001'})).data.added,2);
 let s=(await call('state')).data; const ids=s.contacts.map(x=>x.id);
 await call('contacts/'+ids[0]+'/block',{blocked:true});
 const draft={name:'QA',mode:'simulation',template:'modelo_teste',language:'pt_BR',variables:'',contactIds:ids,consent:true,requestKey:'qa-request-0001'};
 assert.equal((await call('campaigns/preview',draft)).data.count,1);
 assert.equal((await call('campaigns',{...draft,mode:'real',confirmReal:true,requestKey:'qa-request-0002'})).status,400);
 const created=await call('campaigns',draft);assert.equal(created.status,201);assert.equal((await call('campaigns',draft)).data.id,created.data.id);
 let detail;for(let i=0;i<50;i++){detail=(await call('campaigns/'+created.data.id)).data;if(detail.campaign.status==='completed')break;await new Promise(r=>setTimeout(r,30));}
 assert.equal(detail.campaign.simulated,1);assert.equal(detail.messages[0].status,'simulated');assert.equal(detail.messages[0].meta_id,null);
 await call('connection',{appId:'100000000000001',phoneId:'100000000000002',wabaId:'100000000000003',token:'test-not-real-secret'});
 const publicState=await call('state');assert.equal(publicState.data.connection.hasToken,true);assert.ok(!JSON.stringify(publicState).includes('test-not-real-secret'));
 await stop();await start();csrf=(await call('state')).data.csrf;
 assert.equal((await call('state')).data.campaigns.length,1);
});
