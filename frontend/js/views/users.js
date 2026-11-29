import { api } from '../api.js';
import { escapeHtml } from '../utils.js';
import { icon } from '../icons.js';
import { openModal, confirmDialog, toast, errorBanner } from '../ui.js';

export async function renderUsers(root) {
  const { users } = await api.get('/auth/users');
  if (!root.isConnected) return;
  const me = api.getUser();

  root.innerHTML = `
    <div class="page-header">
      <div class="page-title"><h1>Users</h1></div>
      <div class="page-actions"><button type="button" id="add-user">${icon('plus', 18)}<span class="btn-label">Add user</span></button></div>
    </div>
    <div class="card flush">
      <div class="table-wrap">
        <table>
          <thead><tr><th>Email</th><th>Role</th><th></th></tr></thead>
          <tbody>
            ${users.map((u) => `
              <tr>
                <td><div class="cell-main"><span class="name">${escapeHtml(u.email)}</span></div></td>
                <td><span class="badge">${u.role === 'admin' ? 'Admin' : 'Viewer'}</span></td>
                <td class="actions-cell"><div class="row-actions">
                  ${u.id !== me.id
                    ? `<button type="button" class="icon-btn sm danger-icon" data-delete="${u.id}" title="Delete" aria-label="Delete ${escapeHtml(u.email)}">${icon('trash', 16)}</button>`
                    : '<span class="text-faint" style="padding:0 8px">You</span>'}
                </div></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById('add-user').addEventListener('click', () => {
    const { modal, close } = openModal({
      title: 'Add user',
      content: `
        <div data-error></div>
        <form id="user-form" autocomplete="off">
          <div class="field"><label for="user-email">Email</label><input id="user-email" name="email" type="email" required autofocus /></div>
          <div class="field"><label for="user-password">Password</label><input id="user-password" name="password" type="password" minlength="8" required autocomplete="new-password" /></div>
          <div class="field">
            <label for="user-role">Role</label>
            <select id="user-role" name="role">
              <option value="viewer">Viewer</option>
              <option value="admin">Admin</option>
            </select>
          </div>
          <div class="modal-actions">
            <button type="button" class="secondary" data-close>Cancel</button>
            <button type="submit">Add</button>
          </div>
        </form>
      `,
    });
    modal.querySelector('#user-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(e.target));
      try {
        await api.post('/auth/users', data);
        close();
        renderUsers(root);
      } catch (err) {
        modal.querySelector('[data-error]').innerHTML = errorBanner(err.message);
      }
    });
  });

  root.querySelectorAll('[data-delete]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const user = users.find((u) => u.id === btn.dataset.delete);
      if (!await confirmDialog({ title: 'Delete user?', message: user?.email ?? '' })) return;
      try {
        await api.del(`/auth/users/${btn.dataset.delete}`);
        renderUsers(root);
      } catch (err) {
        toast(err.message);
      }
    }));
}
