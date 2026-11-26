'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let tenants = [], current = null;
function toast(message) { $('#toast').textContent = message; $('#toast').hidden = false; clearTimeout(toast.timer); toast.timer = setTimeout(() => $('#toast').hidden = true, 4500); }
async function api(url, body, method = 'POST') {
  const res = await fetch('/api/' + url, body === undefined ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (res.status === 401) { location.href = '/admin/login'; throw new Error('Sessão expirada.'); }
  const data = await res.json(); if (!res.ok) throw new Error(data.error || 'Não foi possível concluir.'); return data;
}
const status = active => active ? '<span class="pill success">Ativo</span>' : '<span class="pill warning">Inativo</span>';
async function loadTenants() {
  tenants = await api('admin/tenants');
  $('#tenant-list').innerHTML = tenants.length ? `<table><thead><tr><th>Cliente</th><th>Usuários</th><th>Conexão Meta</th><th>Status</th><th>Ações</th></tr></thead><tbody>${tenants.map(t => `<tr><td><strong>${esc(t.name)}</strong><small>#${esc(t.id)}</small></td><td>${t.users}</td><td>${t.has_connection ? 'Sim' : 'Não'}</td><td>${status(t.active)}</td><td><button class="text-button" data-users="${esc(t.id)}">Abrir</button> <button class="text-button ${t.active ? 'danger' : ''}" data-tenant-active="${esc(t.id)}" data-value="${t.active ? 0 : 1}">${t.active ? 'Desativar' : 'Ativar'}</button></td></tr>`).join('')}</tbody></table>` : '<div class="empty"><strong>Nenhum cliente ainda</strong></div>';
}
async function loadUsers(id) {
  current = tenants.find(t => String(t.id) === String(id));
  if (!current) { $('#tenant-detail').hidden = true; return; }
  const users = await api(`admin/tenants/${id}/users`);
  $('#tenant-title').textContent = current.name; $('#tenant-detail').hidden = false; $('#delete-form').reset();
  await loadConnection(id);
  $('#user-list').innerHTML = users.length ? `<table><thead><tr><th>E-mail</th><th>Status</th><th>Ações</th></tr></thead><tbody>${users.map(u => `<tr><td>${esc(u.email)}</td><td>${status(u.active)}</td><td><button class="text-button" data-password="${esc(u.id)}">Redefinir senha</button> <button class="text-button ${u.active ? 'danger' : ''}" data-user-active="${esc(u.id)}" data-value="${u.active ? 0 : 1}">${u.active ? 'Desativar' : 'Ativar'}</button></td></tr>`).join('')}</tbody></table>` : '<div class="empty"><strong>Nenhum usuário neste cliente</strong></div>';
}
function showConnection(c) {
  const f = $('#connection-form');
  f.phoneId.value = c?.phoneId || ''; f.wabaId.value = c?.wabaId || '';
  $('#connection-status').textContent = c ? 'Conexão configurada.' : 'Sem conexão configurada.';
  $('#connection-remove').hidden = !c;
}
async function loadConnection(id) {
  showConnection(await api(`admin/tenants/${id}/connection`));
  $('#connection-result').textContent = ''; $('#admin-templates').hidden = true;
}
const needs = t => {
  const n = [];
  if (t.header.type === 'image') n.push('Imagem');
  if (t.header.variables.length) n.push(`${t.header.variables.length} variável(is) no cabeçalho`);
  if (t.body.variables.length) n.push(`${t.body.variables.length} variável(is) no corpo`);
  for (const b of t.buttons) if (b.needsValue) n.push(`Botão "${b.text}" pede valor`);
  return n.length ? n.join(' · ') : 'Nada';
};
function templatesTable(list) {
  return list.length ? `<table><thead><tr><th>Modelo</th><th>Idioma</th><th>Categoria</th><th>O que precisa</th></tr></thead><tbody>${list.map(t => `<tr><td><strong>${esc(t.name)}</strong></td><td>${esc(t.language)}</td><td>${esc(t.category)}</td><td>${t.supported ? esc(needs(t)) : `<span class="pill warning">${esc(t.unsupportedReason)}</span>`}</td></tr>`).join('')}</tbody></table>` : '<div class="empty"><strong>Nenhum modelo aprovado</strong></div>';
}
document.addEventListener('click', async e => {
  const el = e.target.closest('button'); if (!el) return;
  try {
    if (el.id === 'logout') { await api('admin/logout', {}); location.href = '/admin/login'; }
    if (el.id === 'connection-test') {
      $('#connection-result').textContent = 'Testando…';
      const r = await api(`admin/tenants/${current.id}/connection/test`, {});
      $('#connection-result').textContent = r.ok ? `Conectado: ${r.displayPhone || '—'} · ${r.verifiedName || '—'} · qualidade ${r.quality || '—'}` : `Falhou: ${r.error}`;
    }
    if (el.id === 'connection-templates') {
      $('#admin-templates').innerHTML = templatesTable(await api(`admin/tenants/${current.id}/templates`)); $('#admin-templates').hidden = false;
    }
    if (el.id === 'connection-remove') {
      if (!confirm(`Remover a conexão de ${current.name}? Campanhas em andamento ou agendadas serão pausadas.`)) return;
      await api(`admin/tenants/${current.id}/connection`, {}, 'DELETE');
      showConnection(null); $('#connection-result').textContent = ''; $('#admin-templates').hidden = true;
      await loadTenants(); toast('Conexão removida.');
    }
    if (el.dataset.users) { await loadUsers(el.dataset.users); $('#tenant-detail').scrollIntoView({ behavior: 'smooth' }); }
    if (el.dataset.tenantActive) { await api(`admin/tenants/${el.dataset.tenantActive}/active`, { active: el.dataset.value === '1' }); await loadTenants(); if (current) await loadUsers(current.id); }
    if (el.dataset.userActive) { await api(`admin/users/${el.dataset.userActive}/active`, { active: el.dataset.value === '1' }); await loadUsers(current.id); }
    if (el.dataset.password) {
      const password = prompt('Nova senha (mínimo 8 caracteres):'); if (!password) return;
      await api(`admin/users/${el.dataset.password}/password`, { password }); toast('Senha redefinida.');
    }
  } catch (err) { toast(err.message); }
});
$('#tenant-form').addEventListener('submit', async e => {
  e.preventDefault();
  try { await api('admin/tenants', Object.fromEntries(new FormData(e.target))); e.target.reset(); await loadTenants(); toast('Cliente criado.'); } catch (err) { toast(err.message); }
});
$('#connection-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    const body = Object.fromEntries(new FormData(e.target));
    showConnection(await api(`admin/tenants/${current.id}/connection`, body)); await loadTenants(); toast('Conexão salva.');
  } catch (err) { toast(err.message); }
});
$('#user-form').addEventListener('submit', async e => {
  e.preventDefault();
  try { await api('admin/users', { ...Object.fromEntries(new FormData(e.target)), tenantId: current.id }); e.target.reset(); await loadTenants(); await loadUsers(current.id); toast('Usuário criado.'); } catch (err) { toast(err.message); }
});
$('#delete-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api(`admin/tenants/${current.id}`, { confirmName: e.target.confirmName.value }, 'DELETE');
    current = null; $('#tenant-detail').hidden = true; e.target.reset();
    await loadTenants(); window.scrollTo({ top: 0, behavior: 'smooth' }); toast('Cliente excluído.');
  } catch (err) { toast(err.message); }
});
loadTenants().catch(err => toast(err.message));
