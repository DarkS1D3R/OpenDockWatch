import { apiGetApiTokens, apiCreateApiToken, apiRevokeApiToken } from '../api.js';
import { withStatus } from '../lib/settingsSection.js';
import { TOKEN_SCOPES, SCOPE_HELP, formatTokenRow } from '../lib/apiTokens.js';
import ConfirmButton from './ConfirmButton.js';

// The Settings panel's API tokens tab. A new token's plaintext lives only in `created` (component
// state) until dismissed; the list never carries it. See docs/architecture/server.md#api-tokens.
export default {
  name: 'SettingsApiTokens',
  components: { ConfirmButton },
  data() {
    return {
      tokens: [],
      name: '',
      scope: 'read',
      created: null, // { name, token } right after creating
      copied: false,
      loading: false,
      saving: false,
      error: null,
      status: null,
      scopes: TOKEN_SCOPES,
      scopeHelp: SCOPE_HELP,
    };
  },
  computed: {
    rows() {
      return this.tokens.map((t) => formatTokenRow(t));
    },
  },
  async mounted() {
    await this.load();
  },
  // The plaintext must not outlive the tab.
  beforeUnmount() {
    this.created = null;
  },
  methods: {
    async load() {
      this.loading = true;
      try {
        this.tokens = await apiGetApiTokens();
      } catch (err) {
        this.error = err.message;
      } finally {
        this.loading = false;
      }
    },
    create() {
      return withStatus(this, 'saving', async () => {
        const { name, token } = await apiCreateApiToken({ name: this.name.trim(), scope: this.scope });
        this.created = { name, token };
        this.copied = false;
        this.name = '';
        await this.load();
      });
    },
    revoke(id) {
      return withStatus(this, 'saving', async () => {
        await apiRevokeApiToken(id);
        this.status = 'Token revoked.';
        await this.load();
      });
    },
    async copyToken() {
      try {
        await navigator.clipboard.writeText(this.created.token);
        this.copied = true;
      } catch {
        // No clipboard permission (plain http): select the field so Ctrl+C works.
        this.$refs.tokenField.select();
      }
    },
    dismiss() {
      this.created = null;
      this.copied = false;
    },
  },
  template: `
    <div>
      <p class="muted small">
        Bearer tokens let another OpenDockWatch (or a script) call this instance's agent API. A token is
        accepted only on <code>/api/agent/v1</code>, never on the dashboard's own API, and only when
        <code>AGENT_ENABLED=true</code> is set on this instance. For a headless setup use
        <code>npm run create-token</code>.
      </p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-if="status" class="muted small" role="status">{{ status }}</p>

      <div v-if="created" class="token-created" role="status">
        <p><strong>Token for “{{ created.name }}”.</strong> Copy it now: you won't see this again.</p>
        <label class="modal-field">
          New token
          <input ref="tokenField" type="text" readonly :value="created.token" class="mono" @focus="$event.target.select()" />
        </label>
        <div class="modal-actions">
          <button class="small-btn" @click="copyToken">{{ copied ? 'Copied' : 'Copy' }}</button>
          <button class="small-btn" @click="dismiss">Done</button>
        </div>
      </div>

      <form class="token-form" @submit.prevent="create">
        <label class="modal-field">
          Name
          <input type="text" v-model="name" maxlength="64" placeholder="central" />
        </label>
        <label class="modal-field">
          Scope
          <select v-model="scope">
            <option v-for="s in scopes" :key="s" :value="s">{{ s }}</option>
          </select>
        </label>
        <p class="muted small">{{ scopeHelp[scope] }}</p>
        <div class="modal-actions">
          <button type="submit" :disabled="saving || !name.trim()">Create token</button>
        </div>
      </form>

      <p v-if="!loading && !rows.length && !error" class="muted">No tokens yet.</p>
      <div v-else-if="rows.length" class="audit-table-wrap">
        <table class="audit-table">
          <thead>
            <tr><th>Name</th><th>Scope</th><th>Token</th><th>Created</th><th>Last used</th><th>Status</th><th><span class="visually-hidden">Actions</span></th></tr>
          </thead>
          <tbody>
            <tr v-for="r in rows" :key="r.id" :class="{ 'token-revoked': r.revoked }">
              <td>{{ r.name }}</td>
              <td>{{ r.scope }}</td>
              <td class="mono">{{ r.prefix }}</td>
              <td class="muted">{{ r.created }}</td>
              <td class="muted">{{ r.lastUsed }}</td>
              <td>{{ r.status }}</td>
              <td>
                <confirm-button v-if="!r.revoked" label="Revoke" hint="Stops this token working at once" :disabled="saving" @confirm="revoke(r.id)"></confirm-button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  `,
};
