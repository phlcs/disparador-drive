'use strict';
const form = document.querySelector('#login-form');
form.addEventListener('submit', async e => {
  e.preventDefault();
  const button = e.submitter; button.disabled = true;
  const error = document.querySelector('#login-error'); error.textContent = '';
  try {
    const res = await fetch(form.dataset.endpoint || '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Não foi possível entrar.');
    location.href = data.redirect;
  } catch (err) { error.textContent = err.message; } finally { button.disabled = false; }
});
