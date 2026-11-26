'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let me, campaigns = [], optouts = [], currentView = 'overview', detailId = null, detailData = null, loading = false, detailTimer = null;
const labels = { overview: 'Visão geral', campaigns: 'Campanhas', optouts: 'Descadastros', templates: 'Modelos', detail: 'Detalhes da campanha', new: 'Nova campanha' };
const statuses = {scheduled:['Agendada','blue'], running:['Em andamento','blue'], paused:['Pausada','warning'], completed:['Concluída','success'], cancelled:['Cancelada','neutral'], pending:['Na fila','neutral'], processing:['Enviando','blue'], simulated:['Simulada','neutral'], accepted:['Aceita pela Meta','success'], error:['Erro','bad'], blocked:['Descadastrado','warning'], uncertain:['Verificar na Meta','warning']};
const delivery = {sent:'Enviada', delivered:'Entregue', read:'Lida', failed:'Falhou'};
const badge = status => `<span class="pill ${(statuses[status] || ['', 'neutral'])[1]}">${esc((statuses[status] || [status])[0])}</span>`;
const date = d => new Date(d).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'});
// Data/hora do agendamento sempre no fuso de São Paulo: "dd/mm/aaaa às hh:mm".
function spDate(d){
  const p=Object.fromEntries(new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Sao_Paulo',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(d)).map(x=>[x.type,x.value]));
  return `${p.day}/${p.month}/${p.year} às ${p.hour}:${p.minute}`;
}
const scheduledText = c => c.status==='scheduled'&&c.scheduled_at?`Agendada para ${spDate(c.scheduled_at)}`:'';
function initials(email) {
  const local = String(email).split('@')[0];
  const parts = local.split(/[._-]+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : local.slice(0, 2)).toUpperCase();
}
function toast(message) { $('#toast').textContent=message; $('#toast').hidden=false; clearTimeout(toast.timer); toast.timer=setTimeout(()=>$('#toast').hidden=true,4500); }
async function api(url, body) {
  const res = await fetch('/api/'+url, body === undefined ? {} : { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) });
  if (res.status === 401) { location.href = '/login'; throw new Error('Sessão expirada.'); }
  const data = await res.json(); if(!res.ok) throw new Error(data.error || 'Não foi possível concluir.'); return data;
}
function empty(title, text) { return `<div class="empty"><span class="empty-icon">↗</span><strong>${title}</strong><p>${text}</p></div>`; }
function go(view) {
  currentView=view; document.querySelectorAll('.view').forEach(el=>el.hidden=el.id!=='view-'+view);
  document.querySelectorAll('.nav-item').forEach(el=>el.classList.toggle('active',el.dataset.view===(view==='detail'||view==='new'?'campaigns':view)));
  $('#breadcrumb').innerHTML=`${esc(me.tenant.name)} / <b>${labels[view]}</b>`;
  window.scrollTo({top:0,behavior:'smooth'});
  if(view==='templates')loadTemplates();
}
const categories={MARKETING:'Marketing',UTILITY:'Utilidade',AUTHENTICATION:'Autenticação'};
function templateNeeds(t){
  const n=[];
  if(t.header.type==='image')n.push('Imagem');
  if(t.header.variables.length)n.push(`${t.header.variables.length} variável(is) no cabeçalho`);
  if(t.body.variables.length)n.push(`${t.body.variables.length} variável(is) no corpo`);
  for(const b of t.buttons)if(b.needsValue)n.push(`Botão "${b.text}" pede valor`);
  return n.length?n.join(' · '):'Nada além do contato';
}
async function loadTemplates(){
  $('#template-list').innerHTML=empty('Carregando modelos…','Buscando na Meta.');
  try{
    const list=await api('templates');
    $('#template-list').innerHTML=list.length?`<table><thead><tr><th>Modelo</th><th>Idioma</th><th>Categoria</th><th>O que precisa</th></tr></thead><tbody>${list.map(t=>`<tr><td><strong>${esc(t.name)}</strong></td><td>${esc(t.language)}</td><td>${esc(categories[t.category]||t.category)}</td><td>${t.supported?esc(templateNeeds(t)):`<span class="pill warning">${esc(t.unsupportedReason)}</span>`}</td></tr>`).join('')}</tbody></table>`:empty('Nenhum modelo aprovado','Quando a Meta aprovar um modelo, ele aparece aqui.');
  }catch(err){$('#template-list').innerHTML=empty('Não foi possível carregar os modelos',esc(err.message));}
}
const noCampaigns = () => empty('Nenhuma campanha ainda', 'Quando houver campanhas, elas aparecem aqui com o resultado de cada envio.');
function render() {
  const c=campaigns;
  $('#nav-count').textContent=c.length; $('#stat-campaigns').textContent=c.length;
  $('#stat-optouts').textContent=optouts.length;
  $('#stat-sent').textContent=c.reduce((n,x)=>n+(x.accepted||0),0);
  $('#stat-simulated').textContent=c.reduce((n,x)=>n+(x.simulated||0),0);
  $('#recent-campaigns').innerHTML=c.length?c.slice(0,4).map(x=>`<div class="recent-row"><span class="icon-tile">↗</span><div><button class="campaign-name" data-detail="${esc(x.id)}">${esc(x.name)}</button><small>${x.total} contatos · ${x.mode==='simulation'?'Simulação':'Envio real'} · ${scheduledText(x)||date(x.created_at)}</small></div>${badge(x.status)}</div>`).join(''):noCampaigns();
  renderCampaigns(); renderOptouts();
}
function renderCampaigns(){
  const q=$('#campaign-search').value.toLowerCase(), filter=$('#campaign-filter').value;
  const rows=campaigns.filter(c=>c.name.toLowerCase().includes(q)&&(filter==='all'||c.mode===filter));
  $('#campaign-list').innerHTML=rows.length?`<table><thead><tr><th>Campanha</th><th>Modo</th><th>Contatos</th><th>Progresso</th><th>Status</th></tr></thead><tbody>${rows.map(c=>`<tr><td><button class="campaign-name" data-detail="${esc(c.id)}">${esc(c.name)}</button><small>${date(c.created_at)}</small></td><td>${c.mode==='simulation'?'Simulação':'Envio real'}</td><td>${c.total}</td><td>${c.total-c.pending} / ${c.total}<small>${c.error||0} erros</small></td><td>${badge(c.status)}${scheduledText(c)?`<small>${scheduledText(c)}</small>`:''}</td></tr>`).join('')}</tbody></table>`:(q||filter!=='all'?empty('Nenhuma campanha encontrada','Tente outro termo ou filtro.'):noCampaigns());
}
function renderOptouts(){
  $('#optout-list').innerHTML=optouts.length?`<table><thead><tr><th>WhatsApp</th><th>Origem</th><th>Data</th></tr></thead><tbody>${optouts.map(o=>`<tr><td>+${esc(o.phone)}</td><td>${o.source==='whatsapp'?'Respondeu SAIR':esc(o.source)}</td><td>${date(o.created_at)}</td></tr>`).join('')}</tbody></table>`:empty('Nenhum descadastro ainda','Quem responder SAIR aparece aqui automaticamente.');
}
async function refresh(){
  [campaigns, optouts]=await Promise.all([api('campaigns'), api('optouts')]); render();
  if(currentView==='detail'&&detailId) await showDetail(detailId,false);
}
async function showDetail(id, navigate=true){
  const d=await api('campaigns/'+id); detailData=d; detailId=id; const c=d.campaign;
  $('#detail-content').innerHTML=`<div class="page-heading"><div><p class="eyebrow">${c.mode==='simulation'?'SIMULAÇÃO':'ENVIO REAL'} · ${date(c.created_at)}</p><h1>${esc(c.name)}</h1><p class="muted">Modelo: ${esc(c.template_name)} · ${esc(c.language)}</p>${scheduledText(c)?`<p><strong>${scheduledText(c)}</strong></p>`:''}</div>${badge(c.status)}</div><div class="detail-actions"><button class="secondary" data-view="campaigns">← Todas as campanhas</button><button class="secondary" id="export-results">↓ Exportar resultados</button>${c.status==='running'?'<button class="secondary" data-action="pause">Pausar</button>':''}${c.status==='paused'?'<button class="secondary" data-action="resume">Retomar</button>':''}${['running','paused'].includes(c.status)?'<button class="secondary danger" data-action="cancel">Cancelar campanha</button>':''}${c.status==='scheduled'?'<button class="secondary danger" data-action="cancel">Cancelar agendamento</button>':''}</div><div class="stats"><article><span>Destinatários</span><strong>${c.total}</strong><small>Lista desta campanha</small></article><article><span>${c.mode==='simulation'?'Simuladas':'Aceitas pela Meta'}</span><strong>${c.mode==='simulation'?c.simulated:c.accepted}</strong><small>${c.mode==='simulation'?'Nenhum envio externo':'Veja a entrega na tabela'}</small></article><article><span>Na fila</span><strong>${c.pending}</strong><small>Aguardando processamento</small></article><article><span>Erros / incertos</span><strong>${(c.error||0)+(c.uncertain||0)}</strong><small>Confira os detalhes abaixo</small></article></div><p class="muted">Descadastrados: ${c.blocked} · Cancelados: ${c.cancelled} · Entregues: ${c.delivered} · Lidas: ${c.read} · Falhas de entrega: ${c.failed}</p><article class="card table-card"><table class="detail-table"><thead><tr><th>Destinatário</th><th>Status</th><th>Entrega</th><th>Atualização</th><th>Detalhes</th></tr></thead><tbody>${d.messages.map(m=>`<tr><td>+${esc(m.phone)}</td><td>${badge(m.status)}</td><td>${esc(delivery[m.delivery_status]||'—')}</td><td>${m.updated_at?date(m.updated_at):'—'}</td><td>${esc(m.error||'—')}</td></tr>`).join('')}</tbody></table></article>`;
  if(navigate)go('detail');
  clearTimeout(detailTimer);
  if(c.status==='running')detailTimer=setTimeout(()=>{if(currentView==='detail'&&String(detailId)===String(id))showDetail(id,false).catch(()=>{});},3000);
}
// ---------- Nova campanha ----------
let templates=[], draft={};
const newKey=()=>(crypto.randomUUID?crypto.randomUUID():Date.now().toString(36)+Math.random().toString(36).slice(2,12));
const normHeader=h=>String(h).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
function csvHeaders(text){
  text=String(text).replace(/^\uFEFF/,''); const first=text.split(/\r?\n/)[0];
  const d=(first.match(/;/g)||[]).length>(first.match(/,/g)||[]).length?';':',';
  return first.split(d).map(h=>normHeader(h.trim().replace(/^"|"$/g,''))).filter(Boolean);
}
// Mesmo formato do servidor (src/domain.js templateSlots), com o nome de coluna sugerido.
function slotsOf(t){
  const named=t.parameterFormat==='NAMED', s=[];
  if(t.header.type==='text')for(const v of t.header.variables)s.push({key:'header.'+v,label:`Cabeçalho {{${v}}}`,col:named?v:'cabecalho_'+v});
  for(const v of t.body.variables)s.push({key:'body.'+v,label:`Corpo {{${v}}}`,col:named?v:'variavel_'+v});
  for(const b of t.buttons)if(b.needsValue)s.push(b.type==='copy_code'?{key:'button.'+b.index,label:'Botão copiar código',col:'cupom'}:{key:'button.'+b.index,label:`Botão "${b.text}" (link)`,col:'link_botao_'+(b.index+1)});
  return s.map(x=>({...x,col:normHeader(x.col)}));
}
const selectedTemplate=()=>templates[$('#new-template').value];
async function openNew(){
  draft={csv:null,headers:[],image:null,requestKey:newKey()};
  $('#new-form').reset(); $('#new-image-preview').hidden=true; $('#new-schedule-wrap').hidden=true; $('#new-csv-info').textContent='A coluna telefone é obrigatória. Até 1.000 contatos.';
  go('new');
  $('#new-template').innerHTML='<option value="">Carregando…</option>';
  try{
    templates=(await api('templates')).filter(t=>t.supported);
    $('#new-template').innerHTML=templates.length?'<option value="">Escolha um modelo</option>'+templates.map((t,i)=>`<option value="${i}">${esc(t.name)} · ${esc(t.language)}</option>`).join(''):'<option value="">Nenhum modelo aprovado e suportado</option>';
  }catch(err){$('#new-template').innerHTML='<option value="">Não foi possível carregar</option>';toast(err.message);}
  renderNew();
}
function renderNew(){
  const t=selectedTemplate();
  $('#new-template-needs').textContent=t?'Precisa de: '+templateNeeds(t):'';
  $('#new-image-wrap').hidden=!(t&&t.header.type==='image');
  const slots=t?slotsOf(t):[];
  $('#new-mapping-wrap').hidden=!slots.length;
  const prev=Object.fromEntries([...document.querySelectorAll('#new-mapping select')].map(s=>[s.name,s.value]));
  $('#new-mapping').innerHTML=slots.map(s=>{
    const pick=prev[s.key]&&draft.headers.includes(prev[s.key])?prev[s.key]:draft.headers.find(h=>h===s.col||h===normHeader(s.key.split('.')[1]))||'';
    return `<label>${esc(s.label)}<select name="${esc(s.key)}"><option value="">— escolha a coluna —</option>${draft.headers.filter(h=>h!=='telefone').map(h=>`<option ${h===pick?'selected':''}>${esc(h)}</option>`).join('')}</select></label>`;
  }).join('');
}
function newBody(){
  const t=selectedTemplate(), f=$('#new-form');
  if(!t)throw new Error('Escolha um modelo.');
  if(!draft.csv)throw new Error('Escolha o arquivo CSV.');
  const mapping=Object.fromEntries([...document.querySelectorAll('#new-mapping select')].map(s=>[s.name,s.value]));
  let scheduleAt;
  if(f.elements['when'].value==='schedule'){
    const local=f.elements['scheduleAt'].value;
    if(!local)throw new Error('Escolha a data e a hora do agendamento.');
    scheduleAt=new Date(local).toISOString(); // hora local do navegador → ISO com fuso (UTC)
  }
  return {name:f.elements['name'].value.trim(),templateName:t.name,language:t.language,csv:draft.csv,mapping,mode:f.elements['mode'].value,hasImage:Boolean(draft.image),scheduleAt};
}
function renderReview(p,body){
  const sample=p.sample.map(r=>`<li>+${esc(r.phone)} (linha ${r.line}): ${r.values.map(v=>`${esc(v.label)} = “${esc(v.value)}”`).join(' · ')||'sem variáveis'}</li>`).join('');
  $('#review-content').innerHTML=`${p.missing.length?`<p class="error">${p.missing.map(esc).join('<br>')}</p>`:''}<p><strong>${p.valid}</strong> contato(s) válido(s) de ${p.total} · ${p.optedOut} descadastrado(s) fora · ${p.invalidCount} inválido(s)</p><p class="muted">Modo: <strong>${body.mode==='real'?'ENVIO REAL':'Simulação'}</strong></p><p class="muted">${body.scheduleAt?`<strong>Agendada para ${spDate(body.scheduleAt)}</strong>`:'Envio: <strong>agora</strong>'}</p>${p.invalidCount?`<p><strong>Inválidos</strong>${p.invalidCount>p.invalid.length?` (mostrando ${p.invalid.length})`:''}</p><ul class="review-list">${p.invalid.map(i=>`<li>Linha ${i.line}: ${esc(i.reason)}</li>`).join('')}</ul>`:''}${sample?`<p><strong>Amostra</strong></p><ul class="review-list">${sample}</ul>`:''}`;
  $('#review-real-wrap').hidden=body.mode!=='real'; $('#review-real').checked=false;
  $('#review-create').disabled=Boolean(p.missing.length)||!p.valid;
}
async function createCampaign(){
  const body=newBody(), t=selectedTemplate();
  if(body.mode==='real'&&!$('#review-real').checked)throw new Error('Marque que entende que mensagens reais serão enviadas.');
  const payload={...body,requestKey:draft.requestKey,consent:true,confirmReal:body.mode==='real'?true:undefined,image:t.header.type==='image'?draft.image:undefined};
  delete payload.hasImage;
  $('#review-create').disabled=true;
  try{
    const c=await api('campaigns',payload);
    $('#review').close(); draft.requestKey=newKey(); toast('Campanha criada.');
    await refresh(); await showDetail(c.id);
  }finally{$('#review-create').disabled=false;}
}
$('#new-template').addEventListener('change',renderNew);
$('#new-form').addEventListener('change',e=>{if(e.target.name==='when')$('#new-schedule-wrap').hidden=e.target.value!=='schedule';});
$('#new-csv').addEventListener('change',async e=>{
  const file=e.target.files[0]; draft.csv=null; draft.headers=[];
  if(file){draft.csv=await file.text(); draft.headers=csvHeaders(draft.csv); $('#new-csv-info').textContent=`${file.name} · colunas: ${draft.headers.join(', ')||'—'}`;}
  renderNew();
});
$('#new-image').addEventListener('change',e=>{
  const file=e.target.files[0]; draft.image=null; $('#new-image-preview').hidden=true;
  if(!file)return;
  if(!['image/jpeg','image/png'].includes(file.type)){e.target.value='';return toast('A imagem precisa ser JPG ou PNG.');}
  if(file.size>5*1024*1024){e.target.value='';return toast('A imagem pode ter até 5 MB.');}
  const reader=new FileReader();
  reader.onload=()=>{draft.image={base64:String(reader.result).split(',')[1],mimeType:file.type};$('#new-image-preview').src=reader.result;$('#new-image-preview').hidden=false;};
  reader.readAsDataURL(file);
});
$('#new-form').addEventListener('submit',async e=>{
  e.preventDefault();
  try{const body=newBody();renderReview(await api('campaigns/preview',body),body);$('#review').showModal();}catch(err){toast(err.message);}
});
function download(name,text,type='text/csv;charset=utf-8'){const url=URL.createObjectURL(new Blob([text],{type}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
function csvCell(value){ let v=String(value??'');if(/^[=+@\-\t\r]/.test(v))v="'"+v;return '"'+v.replace(/"/g,'""')+'"'; }
document.addEventListener('click',async e=>{
  const el=e.target.closest('button, a'); if(!el)return;
  try{
    if(el.matches('[data-view]'))go(el.dataset.view);
    if(el.matches('[data-detail]'))await showDetail(el.dataset.detail);
    if(el.matches('[data-new]'))await openNew();
    if(el.id==='new-csv-model'){const t=selectedTemplate();if(!t)return toast('Escolha um modelo primeiro.');download('modelo-'+t.name+'.csv','\uFEFF'+[...new Set(['telefone',...slotsOf(t).map(x=>x.col)])].join(';')+'\n');}
    if(el.id==='review-close')$('#review').close();
    if(el.id==='review-create')await createCampaign();
    if(el.dataset.action&&detailId){
      if(el.dataset.action==='cancel'&&!confirm(detailData?.campaign.status==='scheduled'?'Cancelar o agendamento? Nenhuma mensagem será enviada.':'Cancelar a campanha? Os envios pendentes não serão feitos.'))return;
      await api(`campaigns/${detailId}/action`,{action:el.dataset.action}); await refresh(); await showDetail(detailId,false);
    }
    if(el.id==='export-results'&&detailData)download('campanha-'+detailId+'.csv','﻿'+[['telefone','status','entrega','erro','atualizacao'],...detailData.messages.map(m=>[m.phone,m.status,m.delivery_status,m.error,m.updated_at])].map(r=>r.map(csvCell).join(';')).join('\n'));
    if(el.id==='logout'){await api('logout',{});location.href='/login';}
  }catch(err){toast(err.message);}
});
$('#campaign-search').addEventListener('input',renderCampaigns);$('#campaign-filter').addEventListener('change',renderCampaigns);
async function poll(){if(loading||document.hidden)return;loading=true;try{await refresh();}catch(e){toast('Não foi possível conectar ao servidor.');}finally{loading=false;}}
(async()=>{
  try{
    me=await api('me');
    $('#tenant-name').textContent=me.tenant.name; $('#user-email').textContent=me.user.email;
    $('#avatar').textContent=$('#avatar-small').textContent=initials(me.user.email);
    go('overview'); await refresh(); setInterval(poll,5000);
  }catch(err){toast(err.message);}
})();
