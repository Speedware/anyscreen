import { api } from '../api.js';
import { errorBanner } from '../ui.js';

export async function renderLogin(root, onSuccess) {
  const { setupNeeded } = await api.get('/auth/setup-needed');

  root.innerHTML = `
    <div class="auth-screen">
      <div class="auth-box card">
        <div class="auth-brand">
          <img class="brand-logo" src="/logo.svg" alt="" />
          <h1>Anyscreen</h1>
          ${setupNeeded ? '<p>Create the first admin account</p>' : ''}
        </div>
        <div id="error"></div>
        <form id="auth-form">
          <div class="field">
            <label for="auth-email">Email</label>
            <input id="auth-email" type="email" name="email" required autofocus autocomplete="username" />
          </div>
          <div class="field">
            <label for="auth-password">Password</label>
            <input id="auth-password" type="password" name="password" required minlength="8" autocomplete="${setupNeeded ? 'new-password' : 'current-password'}" />
          </div>
          <button type="submit">${setupNeeded ? 'Create account' : 'Sign in'}</button>
        </form>
      </div>
    </div>
  `;

  const form = document.getElementById('auth-form');
  const errorBox = document.getElementById('error');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorBox.innerHTML = '';
    const data = Object.fromEntries(new FormData(form));
    try {
      const result = await api.post(setupNeeded ? '/auth/register' : '/auth/login', data);
      api.setToken(result.token);
      api.setUser(result.user);
      onSuccess();
    } catch (err) {
      errorBox.innerHTML = errorBanner(err.message);
    }
  });
}
