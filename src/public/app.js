'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let state, currentView = 'overview', selected = new Set(), draft = null, detailId = null, detailData = null, loading = false;
const labels = { overview: 'Visão geral', campaigns: 'Campanhas', contacts: 'Contatos', connection: 'Conexão Meta', compose: 'Nova campanha', detail: 'Detalhes da campanha' };
const statuses = {running:['Em andamento','blue'], paused:['Pausada','warning'], completed:['Concluída','success'], cancelled:['Cancelada','neutral'], pending:['Na fila','neutral'], processing:['Enviando','blue'], simulated:['Simulada','neutral'], accepted:['Aceita pela Meta','success'], error:['Erro','bad'], blocked:['Descadastrado','warning'], uncertain:['Verificar na Meta','warning']};
const badge = status => `<span class="pill ${(statuses[status] || ['', 'neutral'])[1]}">${esc((statuses[status] || [status])[0])}</span>`;
const date = d => new Date(d).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'});
function toast(message) { $('#toast').textContent=message; $('#toast').hidden=false; clearTimeout(toast.timer); toast.timer=setTimeout(()=>$('#toast').hidden=true,4500); }
async function api(url, body) {
  const res = await fetch('/api/'+url,body === undefined ? {} : { method:'POST', headers:{'Content-Type':'application/json','X-Local-CSRF':state.csrf},body:JSON.stringify(body) });
  const data = await res.json(); if(!res.ok) throw new Error(data.error || 'Não foi possível concluir.'); return data;
}
function empty(title, text, button='') { return `<div class="empty"><span class="empty-icon">↗</span><strong>${title}</strong><p>${text}</p>${button}</div>`; }
function go(view) {
  currentView=view; document.querySelectorAll('.view').forEach(el=>el.hidden=el.id!=='view-'+view);
  document.querySelectorAll('.nav-item').forEach(el=>el.classList.toggle('active',el.dataset.view===(['detail','compose'].includes(view)?'campaigns':view)));
  $('#breadcrumb').innerHTML=`Meu espaço / <b>${labels[view]}</b>`;
  if(view==='connection') fillConnection();
  if(view==='compose') renderRecipients();
  window.scrollTo({top:0,behavior:'smooth'});
}
function fillConnection() { const form=$('#connection-form'); for(const key of ['appId','phoneId','wabaId']) form.elements[key].value=state.connection[key]; form.elements.token.value=''; $('#token-hint').textContent=state.connection.hasToken?'Um token está salvo. Deixe o campo vazio para mantê-lo; a validade será conferida pela Meta no envio.':'O token é salvo no servidor local e não aparece nas respostas do painel.'; }
function render() {
  const c=state.campaigns;
  $('#nav-count').textContent=c.length; $('#stat-campaigns').textContent=c.length;
  $('#stat-contacts').textContent=state.contacts.filter(x=>!x.blocked).length;
  $('#stat-sent').textContent=c.reduce((n,x)=>n+(x.accepted||0),0);
  $('#stat-simulated').textContent=c.reduce((n,x)=>n+(x.simulated||0),0);
  $('#connection-status').textContent=state.connection.hasToken?'Token configurado · validade não verificada':'Sem token configurado';
  $('#recent-campaigns').innerHTML=c.length?c.slice(0,4).map(x=>`<div class="recent-row"><span class="icon-tile">↗</span><div><button class="campaign-name" data-detail="${x.id}">${esc(x.name)}</button><small>${x.total} contatos · ${x.mode==='simulation'?'Simulação':'Envio real'} · ${date(x.created_at)}</small></div>${badge(x.status)}</div>`).join(''):empty('Sua primeira campanha começa aqui','Importe seus contatos e experimente uma simulação.','<button class="text-button" data-new>Criar minha primeira campanha →</button>');
  renderCampaigns(); renderContacts();
}
function renderCampaigns(){
  const q=$('#campaign-search').value.toLowerCase(), filter=$('#campaign-filter').value;
  const rows=state.campaigns.filter(c=>c.name.toLowerCase().includes(q)&&(filter==='all'||c.mode===filter));
  $('#campaign-list').innerHTML=rows.length?`<table><thead><tr><th>Campanha</th><th>Modo</th><th>Contatos</th><th>Progresso</th><th>Status</th></tr></thead><tbody>${rows.map(c=>`<tr><td><button class="campaign-name" data-detail="${c.id}">${esc(c.name)}</button><small>${date(c.created_at)}</small></td><td>${c.mode==='simulation'?'Simulação':'Envio real'}</td><td>${c.total}</td><td>${c.total-c.pending} / ${c.total}<small>${c.errors||0} erros</small></td><td>${badge(c.status)}</td></tr>`).join('')}</tbody></table>`:empty('Nenhuma campanha por aqui',q?'Tente outro termo na busca.':'Prepare uma campanha e acompanhe os resultados nesta tela.','<button class="text-button" data-new>＋ Criar campanha</button>');
}
function renderContacts(){
  const q=$('#contact-search').value.toLowerCase(); const rows=state.contacts.filter(c=>c.name.toLowerCase().includes(q)||c.phone.includes(q));
  $('#contact-count').textContent=`${state.contacts.length} contatos · ${state.contacts.filter(c=>c.blocked).length} descadastrados`;
  $('#contacts-list').innerHTML=rows.length?`<table><thead><tr><th>Contato</th><th>WhatsApp</th><th>Status</th><th>Ação</th></tr></thead><tbody>${rows.map(c=>`<tr><td><strong>${esc(c.name)}</strong></td><td>+${esc(c.phone)}</td><td>${c.blocked?badge('blocked'):'<span class="pill success">Disponível</span>'}</td><td><button class="text-button ${c.blocked?'':'danger'}" data-block="${c.id}" data-blocked="${c.blocked?0:1}">${c.blocked?'Reativar':'Descadastrar'}</button></td></tr>`).join('')}</tbody></table>`:empty('Uma boa conversa começa com sua base',q?'Nenhum contato corresponde à busca.':'Importe um CSV com nome e telefone. Duplicados são ignorados.','<button class="text-button" id="empty-import">↑ Importar contatos</button>');
}
function renderRecipients(){
  const contacts=state.contacts; selected=new Set([...selected].filter(id=>contacts.some(c=>c.id===id&&!c.blocked)));
  $('#recipient-list').innerHTML=contacts.length?contacts.map(c=>`<label class="recipient"><input type="checkbox" data-recipient="${c.id}" ${selected.has(c.id)?'checked':''} ${c.blocked?'disabled':''}><div>${esc(c.name)}<small>+${esc(c.phone)}</small></div>${c.blocked?badge('blocked'):''}</label>`).join(''):empty('Você ainda não tem contatos','Digite um telefone para testar, sem precisar de CSV.','<button type="button" class="text-button" data-add-contact>＋ Digitar contato</button>');
  updateSelection();
}
function updateSelection(){ $('#selected-count').textContent=`${selected.size} selecionados`; const total=state.contacts.filter(c=>!c.blocked).length; $('#select-all').checked=total>0&&selected.size===total; $('#select-all').indeterminate=selected.size>0&&selected.size<total; }
function newCampaign(){ $('#campaign-form').reset(); selected=new Set(state.contacts.filter(c=>!c.blocked).map(c=>c.id)); $('#compose-error').textContent=''; draft=null; go('compose'); }
async function refresh(){state=await api('state'); render(); if(currentView==='detail'&&detailId) await showDetail(detailId,false);}
async function showDetail(id, navigate=true){
  const d=await api('campaigns/'+id); detailData=d; detailId=id; const c=d.campaign;
  $('#detail-content').innerHTML=`<div class="page-heading"><div><p class="eyebrow">${c.mode==='simulation'?'SIMULAÇÃO':'ENVIO REAL'} · ${date(c.created_at)}</p><h1>${esc(c.name)}</h1><p class="muted">Modelo: ${esc(c.template)} · ${esc(c.language)}</p></div>${badge(c.status)}</div><div class="detail-actions"><button class="secondary" data-view="campaigns">← Todas as campanhas</button>${['running','paused'].includes(c.status)?`<button class="secondary" data-action="${c.status==='running'?'pause':'resume'}">${c.status==='running'?'Pausar fila':'Retomar fila'}</button><button class="secondary danger" data-action="cancel">Cancelar pendentes</button>`:''}<button class="secondary" id="export-results">↓ Exportar resultados</button></div><div class="stats"><article><span>Destinatários</span><strong>${c.total}</strong><small>Lista desta campanha</small></article><article><span>${c.mode==='simulation'?'Simuladas':'Aceitas pela Meta'}</span><strong>${c.mode==='simulation'?c.simulated:c.accepted}</strong><small>${c.mode==='simulation'?'Nenhum envio externo':'Entrega ainda não confirmada'}</small></article><article><span>Na fila</span><strong>${c.pending}</strong><small>Aguardando processamento</small></article><article><span>Erros / incertos</span><strong>${(c.errors||0)+(c.uncertain||0)}</strong><small>Confira os detalhes abaixo</small></article></div><p class="notice">${c.mode==='simulation'?'Esta campanha é uma simulação: nenhuma mensagem foi enviada ao WhatsApp.':'Aceita pela Meta significa que a API recebeu a solicitação. Confirmações de entrega e leitura dependem de um webhook público.'} Pausar ou cancelar afeta os próximos envios; uma mensagem já em processamento pode ser concluída.</p><article class="card table-card"><table class="detail-table"><thead><tr><th>Destinatário</th><th>Status</th><th>Atualização</th><th>Detalhes</th></tr></thead><tbody>${d.messages.map(m=>`<tr><td><strong>${esc(m.name)}</strong><small>+${esc(m.phone)}</small></td><td>${badge(m.status)}</td><td>${m.updated_at?date(m.updated_at):'—'}</td><td>${esc(m.error|| (m.meta_id?'Aceita pela API · ID registrado':'—'))}</td></tr>`).join('')}</tbody></table></article>`;
  if(navigate)go('detail');
}
function download(name,text,type='text/csv;charset=utf-8'){const url=URL.createObjectURL(new Blob([text],{type}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
function csvCell(value){ let v=String(value??'');if(/^[=+@\-\t\r]/.test(v))v="'"+v;return '"'+v.replace(/"/g,'""')+'"'; }
document.addEventListener('click',async e=>{
  const el=e.target.closest('button, a'); if(!el)return;
  try{
    if(el.matches('[data-view]'))go(el.dataset.view);
    if(el.matches('[data-new]'))newCampaign();
    if(el.matches('[data-add-contact]')){ $('#contact-error').textContent=''; $('#contact-dialog').showModal(); }
    if(el.id==='close-contact')$('#contact-dialog').close();
    if(el.matches('[data-detail]'))await showDetail(Number(el.dataset.detail));
    if(el.matches('[data-block]')){if(el.dataset.blocked==='0'&&!confirm('Reative apenas se o contato autorizou receber mensagens novamente. Confirmar?'))return;await api('contacts/'+el.dataset.block+'/block',{blocked:el.dataset.blocked==='1'});await refresh();toast(el.dataset.blocked==='1'?'Contato descadastrado. Novos envios serão bloqueados.':'Contato reativado.');}
    if(el.id==='import-button'||el.id==='empty-import')$('#csv-file').click();
    if(el.id==='download-example')download('modelo-contatos.csv','\uFEFFnome;telefone\nPedro;5521999990000\n');
    if(el.id==='close-review'||el.id==='back-review')$('#review-dialog').close();
    if(el.matches('[data-action]')){if(el.dataset.action==='cancel'&&!confirm('Cancelar todas as mensagens ainda pendentes?'))return;await api('campaigns/'+detailId+'/action',{action:el.dataset.action});await refresh();}
    if(el.id==='export-results'&&detailData)download('campanha-'+detailId+'.csv','\uFEFF'+[['nome','telefone','status','id_meta','erro','atualizacao'],...detailData.messages.map(m=>[m.name,m.phone,m.status,m.meta_id,m.error,m.updated_at])].map(r=>r.map(csvCell).join(';')).join('\n'));
    if(el.id==='clear-token'){ if(!confirm('Remover o token salvo neste computador?'))return;const f=$('#connection-form');await api('connection',{appId:f.elements.appId.value,phoneId:f.elements.phoneId.value,wabaId:f.elements.wabaId.value,clearToken:true});await refresh();fillConnection();toast('Token removido.'); }
  }catch(err){toast(err.message);}
});
$('#campaign-search').addEventListener('input',renderCampaigns);$('#campaign-filter').addEventListener('change',renderCampaigns);$('#contact-search').addEventListener('input',renderContacts);
$('#select-all').addEventListener('change',e=>{selected=new Set(e.target.checked?state.contacts.filter(c=>!c.blocked).map(c=>c.id):[]);renderRecipients();});
$('#recipient-list').addEventListener('change',e=>{const id=Number(e.target.dataset.recipient);if(!id)return;e.target.checked?selected.add(id):selected.delete(id);updateSelection();});
$('#csv-file').addEventListener('change',async e=>{const file=e.target.files[0];if(!file)return;try{if(file.size>1500000)throw new Error('Use um CSV de até 1,5 MB.');const r=await api('contacts/import',{csv:await file.text()});await refresh();toast(`${r.added} contatos importados · ${r.duplicates} duplicados ignorados.`);}catch(err){toast(err.message);}finally{e.target.value='';}});
$('#connection-form').addEventListener('submit',async e=>{e.preventDefault();const button=e.submitter;button.disabled=true;try{await api('connection',Object.fromEntries(new FormData(e.target)));await refresh();fillConnection();$('#connection-result').textContent='Conexão salva. O token será validado pela Meta no próximo envio.';$('#connection-result').className='connection-ok';}catch(err){$('#connection-result').textContent=err.message;$('#connection-result').className='error';}finally{button.disabled=false;}});
$('#campaign-form').addEventListener('submit',async e=>{e.preventDefault();const b=e.submitter;b.disabled=true;$('#compose-error').textContent='';try{
  const values=Object.fromEntries(new FormData(e.target));draft={...values,consent:values.consent==='on',named:values.named==='on',contactIds:[...selected],requestKey:crypto.randomUUID()};
  const preview=await api('campaigns/preview',draft);
  if(draft.mode==='real'&&!state.connection.hasToken)throw new Error('Configure um token na aba Conexão Meta antes do envio real.');
  $('#review-body').innerHTML=`<p><b>${esc(draft.name)}</b><br>${preview.count} destinatários · ${draft.mode==='simulation'?'Simulação sem envio':'Envio real pelo WhatsApp'}<br>Modelo <b>${esc(draft.template)}</b> · ${esc(draft.language)}</p><div class="notice">${draft.mode==='simulation'?'Nenhuma mensagem sairá do computador. Vamos simular a fila e registrar os resultados.':'Ao confirmar, serão enviadas mensagens reais aos contatos selecionados. Podem existir cobranças da Meta. Confira o modelo e os destinatários.'}</div><h3>Amostra de destinatários</h3><table><tbody>${preview.sample.map(c=>`<tr><td>${esc(c.name)}<small>+${esc(c.phone)}</small></td><td>${c.parameters.length?c.parameters.map(p=>`${esc(p.column)}: ${esc(p.value)}`).join('<br>'):'Sem variáveis'}</td></tr>`).join('')}</tbody></table>${preview.excluded?`<p>${preview.excluded} descadastrados excluídos.</p>`:''}`;
  $('#confirm-campaign').textContent=draft.mode==='simulation'?'Iniciar simulação':'Confirmar envio real';$('#review-error').textContent='';$('#review-dialog').showModal();
}catch(err){$('#compose-error').textContent=err.message;}finally{b.disabled=false;}});
$('#confirm-campaign').addEventListener('click',async e=>{e.target.disabled=true;try{const result=await api('campaigns',{...draft,confirmReal:draft.mode==='real'});$('#review-dialog').close();await refresh();await showDetail(result.id);toast(draft.mode==='simulation'?'Simulação iniciada.':'Campanha iniciada.');draft=null;}catch(err){$('#review-error').textContent=err.message;}finally{e.target.disabled=false;}});
async function poll(){if(loading||document.hidden||$('#review-dialog').open)return;loading=true;try{await refresh();}catch(e){toast('Não foi possível conectar ao servidor local. Verifique se ele está aberto.');}finally{loading=false;}}
refresh().catch(e=>toast(e.message));setInterval(poll,2500);

$('#contact-form').addEventListener('submit',async e=>{
  e.preventDefault(); const button=e.submitter; button.disabled=true; $('#contact-error').textContent='';
  try {
    const values=Object.fromEntries(new FormData(e.target));
    const quote=value=>'"'+String(value).replace(/"/g,'""')+'"';
    await api('contacts/import',{csv:'nome,telefone\n'+quote(values.name.trim())+','+quote(values.phone)});
    await refresh();
    let phone=values.phone.replace(/\D/g,''); if(phone.length===10||phone.length===11)phone='55'+phone;
    const contact=state.contacts.find(c=>c.phone===phone);
    if(!contact)throw new Error('Não foi possível localizar o contato adicionado.');
    if(contact.blocked)throw new Error('Este telefone está descadastrado. Reative-o na aba Contatos apenas se houver nova autorização.');
    selected.add(contact.id);
    if(currentView==='compose')renderRecipients();
    $('#contact-dialog').close();
    toast('Contato disponível'+(currentView==='compose'?' e selecionado para a campanha.':'. Agora você pode criar sua campanha.'));
  }catch(err){$('#contact-error').textContent=err.message;}finally{button.disabled=false;}
});
