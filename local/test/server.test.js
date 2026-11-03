const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'); const os=require('node:os'); const path=require('node:path');
test('fluxo local: proteção, importação, opt-out, idempotência, simulação e persistência',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'disparador-test-')); let child;
 async function start(){child=spawn(process.execPath,['local/server.js'],{env:{...process.env,PORT:'3039',LOCAL_DATA_DIR:dir,LOCAL_TICK_MS:'25'},stdio:['ignore','pipe','pipe']});await new Promise((resolve,reject)=>{child.stdout.on('data',d=>{if(d.toString().includes('Disparador local:'))resolve();});child.on('error',reject);child.on('exit',c=>reject(new Error('Servidor saiu: '+c)));});}
 const base='http://127.0.0.1:3039';let csrf;
 async function call(route,body,headers={}){const r=await fetch(base+'/api/'+route,{method:body?'POST':'GET',headers:{'content-type':'application/json','x-local-csrf':csrf||'',...headers},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,data:await r.json()};}
 try{
 await start();csrf=(await call('state')).data.csrf;
 assert.equal((await call('contacts/import',{csv:'nome,telefone\nTeste,21979669947'},{'x-local-csrf':'errado'})).status,403);
 assert.equal((await call('contacts/import',{csv:'nome,telefone\nTeste,21979669947\nTeste,21979669947\nOutro,21983052375'})).data.added,2);
 let s=(await call('state')).data; const ids=s.contacts.map(x=>x.id);
 await call('contacts/'+ids[0]+'/block',{blocked:true});
 const draft={name:'QA local',mode:'simulation',template:'jaspers_market_plain_text_v1',language:'en_US',variables:'',contactIds:ids,consent:true,requestKey:'qa-request-0001'};
 assert.equal((await call('campaigns/preview',draft)).data.count,1);
 assert.equal((await call('campaigns',{...draft,mode:'real',confirmReal:true,requestKey:'qa-request-0002'})).status,400);
 const created=await call('campaigns',draft);assert.equal(created.status,201);assert.equal((await call('campaigns',draft)).data.id,created.data.id);
 let detail;for(let i=0;i<50;i++){detail=(await call('campaigns/'+created.data.id)).data;if(detail.campaign.status==='completed')break;await new Promise(r=>setTimeout(r,30));}
 assert.equal(detail.campaign.simulated,1);assert.equal(detail.messages[0].status,'simulated');assert.equal(detail.messages[0].meta_id,null);
 await call('connection',{appId:'1010573852080330',phoneId:'831954436678642',wabaId:'2237012020123283',token:'test-not-real-secret'});
 const publicState=await call('state');assert.equal(publicState.data.connection.hasToken,true);assert.ok(!JSON.stringify(publicState).includes('test-not-real-secret'));
 await new Promise(r=>{child.once('exit',r);child.kill('SIGTERM');});await start();csrf=(await call('state')).data.csrf;
 assert.equal((await call('state')).data.campaigns.length,1);
 }finally{if(child?.exitCode===null)await new Promise(r=>{child.once('exit',r);child.kill('SIGTERM');});fs.rmSync(dir,{recursive:true,force:true});}
});
