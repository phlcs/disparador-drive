'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let me, campaigns = [], optouts = [], currentView = 'overview', detailId = null, detailData = null, loading = false;
const labels = { overview: 'Visão geral', campaigns: 'Campanhas', optouts: 'Descadastros', templates: 'Modelos', detail: 'Detalhes da campanha' };
const statuses = {scheduled:['Agendada','blue'], running:['Em andamento','blue'], paused:['Pausada','warning'], completed:['Concluída','success'], cancelled:['Cancelada','neutral'], pending:['Na fila','neutral'], processing:['Enviando','blue'], simulated:['Simulada','neutral'], accepted:['Aceita pela Meta','success'], error:['Erro','bad'], blocked:['Descadastrado','warning'], uncertain:['Verificar na Meta','warning']};
const delivery = {sent:'Enviada', delivered:'Entregue', read:'Lida', failed:'Falhou'};
const badge = status => `<span class="pill ${(statuses[status] || ['', 'neutral'])[1]}">${esc((statuses[status] || [status])[0])}</span>`;
const date = d => new Date(d).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'});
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
  document.querySelectorAll('.nav-item').forEach(el=>el.classList.toggle('active',el.dataset.view===(view==='detail'?'campaigns':view)));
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
  $('#recent-campaigns').innerHTML=c.length?c.slice(0,4).map(x=>`<div class="recent-row"><span class="icon-tile">↗</span><div><button class="campaign-name" data-detail="${esc(x.id)}">${esc(x.name)}</button><small>${x.total} contatos · ${x.mode==='simulation'?'Simulação':'Envio real'} · ${date(x.created_at)}</small></div>${badge(x.status)}</div>`).join(''):noCampaigns();
  renderCampaigns(); renderOptouts();
}
function renderCampaigns(){
  const q=$('#campaign-search').value.toLowerCase(), filter=$('#campaign-filter').value;
  const rows=campaigns.filter(c=>c.name.toLowerCase().includes(q)&&(filter==='all'||c.mode===filter));
  $('#campaign-list').innerHTML=rows.length?`<table><thead><tr><th>Campanha</th><th>Modo</th><th>Contatos</th><th>Progresso</th><th>Status</th></tr></thead><tbody>${rows.map(c=>`<tr><td><button class="campaign-name" data-detail="${esc(c.id)}">${esc(c.name)}</button><small>${date(c.created_at)}</small></td><td>${c.mode==='simulation'?'Simulação':'Envio real'}</td><td>${c.total}</td><td>${c.total-c.pending} / ${c.total}<small>${c.error||0} erros</small></td><td>${badge(c.status)}</td></tr>`).join('')}</tbody></table>`:(q||filter!=='all'?empty('Nenhuma campanha encontrada','Tente outro termo ou filtro.'):noCampaigns());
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
  $('#detail-content').innerHTML=`<div class="page-heading"><div><p class="eyebrow">${c.mode==='simulation'?'SIMULAÇÃO':'ENVIO REAL'} · ${date(c.created_at)}</p><h1>${esc(c.name)}</h1><p class="muted">Modelo: ${esc(c.template_name)} · ${esc(c.language)}</p></div>${badge(c.status)}</div><div class="detail-actions"><button class="secondary" data-view="campaigns">← Todas as campanhas</button><button class="secondary" id="export-results">↓ Exportar resultados</button></div><div class="stats"><article><span>Destinatários</span><strong>${c.total}</strong><small>Lista desta campanha</small></article><article><span>${c.mode==='simulation'?'Simuladas':'Aceitas pela Meta'}</span><strong>${c.mode==='simulation'?c.simulated:c.accepted}</strong><small>${c.mode==='simulation'?'Nenhum envio externo':'Veja a entrega na tabela'}</small></article><article><span>Na fila</span><strong>${c.pending}</strong><small>Aguardando processamento</small></article><article><span>Erros / incertos</span><strong>${(c.error||0)+(c.uncertain||0)}</strong><small>Confira os detalhes abaixo</small></article></div><article class="card table-card"><table class="detail-table"><thead><tr><th>Destinatário</th><th>Status</th><th>Entrega</th><th>Atualização</th><th>Detalhes</th></tr></thead><tbody>${d.messages.map(m=>`<tr><td>+${esc(m.phone)}</td><td>${badge(m.status)}</td><td>${esc(delivery[m.delivery_status]||'—')}</td><td>${m.updated_at?date(m.updated_at):'—'}</td><td>${esc(m.error||'—')}</td></tr>`).join('')}</tbody></table></article>`;
  if(navigate)go('detail');
}
function download(name,text,type='text/csv;charset=utf-8'){const url=URL.createObjectURL(new Blob([text],{type}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
function csvCell(value){ let v=String(value??'');if(/^[=+@\-\t\r]/.test(v))v="'"+v;return '"'+v.replace(/"/g,'""')+'"'; }
document.addEventListener('click',async e=>{
  const el=e.target.closest('button, a'); if(!el)return;
  try{
    if(el.matches('[data-view]'))go(el.dataset.view);
    if(el.matches('[data-detail]'))await showDetail(el.dataset.detail);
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
