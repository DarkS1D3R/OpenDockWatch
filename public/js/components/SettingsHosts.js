import { apiGetHostsConfig, apiAddHost, apiUpdateHost, apiDeleteHost, apiTestHost, apiTestDraftHost } from '../api.js';
import { withStatus } from '../lib/settingsSection.js';
import {
  emptyHostDraft,
  draftFromAgentUrl,
  agentBody,
  agentTestMessage,
  hostAddressLabel,
  insecureBlocked,
  INSECURE_TITLE,
  defaultPortFor,
  portAfterHttpsToggle,
} from '../lib/hostForm.js';
import ConfirmButton from './ConfirmButton.js';

// The Settings panel's Hosts tab. Split out of the former single SettingsPanel.js - see
// SettingsWebhook.js for the reasoning.
export default {
  name: 'SettingsHosts',
  components: { ConfirmButton },
  emits: ['hosts-changed'],
  data() {
    return {
      hosts: [],
      newHost: emptyHostDraft(),
      saving: false,
      error: null,
      status: null,
      editingHostId: null,
      editHostDraft: emptyHostDraft(),
      replacingToken: false, // an edit shows "token set" until Replace is pressed
      testingHostId: null,
      hostTestResults: {}, // hostId -> { ok, message }; 'new' and 'edit' hold the form's draft tests
      insecureTitle: INSECURE_TITLE,
    };
  },
  async mounted() {
    try {
      this.hosts = await apiGetHostsConfig();
    } catch (err) {
      this.error = err.message;
    }
  },
  computed: {
    editingHost() {
      return this.hosts.find((h) => h.id === this.editingHostId) || null;
    },
    canAdd() {
      if (this.saving || !this.newHost.id) return false;
      return this.newHost.type === 'agent' ? !!(this.newHost.address.trim() && this.newHost.token) && !insecureBlocked(this.newHost) : true;
    },
    // A stored token is only sent to the address it was saved for, so a changed address needs a typed one.
    addressChanged() {
      const host = this.editingHost;
      const d = this.editHostDraft;
      if (!host || d.type !== 'agent') return false;
      const saved = draftFromAgentUrl(host.agentUrl);
      return d.address.trim() !== saved.address || Number(d.port) !== saved.port || !!d.https !== saved.https;
    },
    tokenFieldShown() {
      return this.replacingToken || this.addressChanged;
    },
    editTokenMissing() {
      return this.tokenFieldShown && !this.editHostDraft.token;
    },
    canSaveEdit() {
      if (this.saving || this.editTokenMissing) return false;
      return this.editHostDraft.type !== 'agent' || (!!this.editHostDraft.address.trim() && !insecureBlocked(this.editHostDraft));
    },
    canTestEdit() {
      return !!this.editHostDraft.address.trim() && !this.editTokenMissing && !insecureBlocked(this.editHostDraft);
    },
    canTestNew() {
      return !!this.newHost.address.trim() && !!this.newHost.token && !insecureBlocked(this.newHost);
    },
  },
  methods: {
    addHost() {
      const draft = this.newHost;
      const body = draft.type === 'agent' ? agentBody(draft) : { id: draft.id, name: draft.name, dockerHost: draft.dockerHost };
      return withStatus(this, 'saving', async () => {
        this.hosts = await apiAddHost(body);
        this.newHost = emptyHostDraft();
        this.clearDraftResult('new');
        this.status = 'Host added.';
        this.$emit('hosts-changed');
      });
    },
    startEditHost(host) {
      this.editingHostId = host.id;
      this.replacingToken = false;
      this.clearDraftResult('edit');
      this.editHostDraft =
        host.type === 'agent'
          ? {
              ...emptyHostDraft(),
              type: 'agent',
              id: host.id,
              name: host.name || '',
              ...draftFromAgentUrl(host.agentUrl),
              allowInsecure: host.allowInsecure === true,
            }
          : { ...emptyHostDraft(), id: host.id, name: host.name || '', dockerHost: host.dockerHost || '' };
      this.error = null;
      this.status = null;
    },
    cancelEditHost() {
      this.editingHostId = null;
    },
    saveEditHost(id) {
      const draft = this.editHostDraft;
      const body = draft.type === 'agent' ? agentBody(draft) : { name: draft.name, dockerHost: draft.dockerHost };
      return withStatus(this, 'saving', async () => {
        this.hosts = await apiUpdateHost(id, body);
        this.editingHostId = null;
        this.status = 'Host updated.';
        this.$emit('hosts-changed');
      });
    },
    removeHost(id) {
      return withStatus(this, 'saving', async () => {
        this.hosts = await apiDeleteHost(id);
        this.status = 'Host removed.';
        this.$emit('hosts-changed');
      });
    },
    async testHostConnection(id) {
      this.testingHostId = id;
      this.hostTestResults = { ...this.hostTestResults, [id]: null };
      try {
        const result = await apiTestHost(id);
        const message = result.agent ? agentTestMessage(result) : 'Connected.';
        this.hostTestResults = { ...this.hostTestResults, [id]: { ok: true, message } };
        // The agent's version and scope are now known, so the list's line is refreshed too.
        if (result.agent) this.hosts = await apiGetHostsConfig();
      } catch (err) {
        // The real docker/ssh stderr, not a generic "unreachable" - e.g. "Host key verification
        // failed" or "Permission denied (publickey)" tells the user exactly what to fix.
        this.hostTestResults = { ...this.hostTestResults, [id]: { ok: false, message: err.message } };
      } finally {
        this.testingHostId = null;
      }
    },
    // Tests the form's own values, saving nothing; an edit with no new token tests with the stored one.
    async testDraft(key) {
      const draft = key === 'new' ? this.newHost : this.editHostDraft;
      this.testingHostId = key;
      this.hostTestResults = { ...this.hostTestResults, [key]: null };
      try {
        const body = agentBody(key === 'new' ? { ...draft, id: '' } : draft);
        const result = await apiTestDraftHost(body);
        this.hostTestResults = { ...this.hostTestResults, [key]: { ok: true, message: agentTestMessage(result) } };
      } catch (err) {
        this.hostTestResults = { ...this.hostTestResults, [key]: { ok: false, message: err.message } };
      } finally {
        this.testingHostId = null;
      }
    },
    defaultPortFor,
    onHttpsToggle(draft, key, https) {
      draft.port = portAfterHttpsToggle(draft.port, https);
      this.clearDraftResult(key);
    },
    clearDraftResult(key) {
      this.hostTestResults = { ...this.hostTestResults, [key]: null };
    },
    addressLabel: hostAddressLabel,
  },
  template: `
    <div>
      <p class="muted small">
        Docker or Podman hosts this dashboard monitors. Add a remote one as
        <code>ssh://user@host[:port]</code> — the container's docker CLI reaches it using the
        SSH keys already mounted in, no password needed here — or another socket on this machine
        as <code>unix:///path/to/podman.sock</code> (mounted into the container). A machine running
        another OpenDockWatch with its agent API switched on is added by address and API token.
        Changes apply immediately, no restart required.
      </p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-if="status" class="muted small" role="status">{{ status }}</p>

      <div v-for="h in hosts" :key="h.id" class="host-row">
        <template v-if="editingHostId === h.id">
          <div class="view-toggle host-type-switch" role="group" aria-label="Host type (cannot be changed; remove the host and add it again)">
            <button type="button" disabled :class="{ active: editHostDraft.type === 'docker' }" :aria-pressed="String(editHostDraft.type === 'docker')">Docker CLI (local/SSH/socket)</button>
            <button type="button" disabled :class="{ active: editHostDraft.type === 'agent' }" :aria-pressed="String(editHostDraft.type === 'agent')">OpenDockWatch agent (API)</button>
          </div>
          <label class="modal-field">
            Display name
            <input type="text" v-model="editHostDraft.name" :placeholder="h.id" />
          </label>
          <template v-if="editHostDraft.type === 'agent'">
            <label class="modal-field">
              Address (IP or domain name)
              <input type="text" v-model="editHostDraft.address" placeholder="edge-01.example.com" @input="clearDraftResult('edit')" />
            </label>
            <label class="modal-field">
              Port
              <input type="number" min="1" max="65535" v-model="editHostDraft.port" :placeholder="String(defaultPortFor(editHostDraft.https))" @input="clearDraftResult('edit')" />
            </label>
            <label class="checkbox-label">
              <input type="checkbox" v-model="editHostDraft.https" @change="onHttpsToggle(editHostDraft, 'edit', $event.target.checked)" /> Use HTTPS
            </label>
            <label v-if="!editHostDraft.https" class="checkbox-label">
              <input type="checkbox" v-model="editHostDraft.allowInsecure" @change="clearDraftResult('edit')" /> Allow plain HTTP (trusted network only)
            </label>
            <p v-if="!editHostDraft.https" class="host-insecure-note small" role="note">Warning: plain HTTP sends the API token unencrypted. Tick the box only on a network you trust; otherwise use HTTPS behind a reverse proxy.</p>
            <div class="modal-field">
              <template v-if="!tokenFieldShown">
                <span>API token</span>
                <span class="muted small">
                  <template v-if="h.tokenSet && !h.tokenError">token set</template>
                  <template v-else-if="h.tokenSet">token set but unreadable</template>
                  <template v-else>no token stored</template>
                  <button type="button" class="small-btn" @click="replacingToken = true">Replace</button>
                </span>
              </template>
              <label v-else>
                New API token
                <input type="password" autocomplete="new-password" v-model="editHostDraft.token" placeholder="odw_…" @input="clearDraftResult('edit')" />
                <button v-if="!addressChanged" type="button" class="small-btn" @click="replacingToken = false; editHostDraft.token = ''">Keep the current token</button>
              </label>
              <p v-if="addressChanged" class="muted small">The address changed, so the token must be entered again: a stored token is only sent to the address it was saved for.</p>
              <p v-if="h.tokenError" class="error small" role="alert">{{ h.tokenError }}</p>
            </div>
            <p v-if="hostTestResults.edit" :class="hostTestResults.edit.ok ? 'muted small' : 'error'" role="status">
              {{ hostTestResults.edit.ok ? '✓' : '✕' }} {{ hostTestResults.edit.message }}
            </p>
          </template>
          <label v-else class="modal-field">
            Docker host
            <input type="text" v-model="editHostDraft.dockerHost" placeholder="ssh://user@host or unix:///path (blank = local socket)" />
          </label>
          <div class="modal-actions">
            <button :disabled="!canSaveEdit" @click="saveEditHost(h.id)">Save</button>
            <button v-if="editHostDraft.type === 'agent'" class="small-btn" :disabled="testingHostId === 'edit' || !canTestEdit" @click="testDraft('edit')">
              {{ testingHostId === 'edit' ? 'Testing…' : 'Test connection' }}
            </button>
            <button :disabled="saving" @click="cancelEditHost">Cancel</button>
          </div>
        </template>
        <template v-else>
          <div class="host-row-main">
            <strong>{{ h.name || h.id }}</strong>
            <span v-if="h.type === 'agent'" class="host-kind muted" title="Reached through another OpenDockWatch's agent API">API</span>
            <span v-if="h.insecure" class="host-kind host-insecure" :title="insecureTitle">Plain HTTP</span>
            <span class="muted small">{{ addressLabel(h) }}</span>
          </div>
          <p v-if="h.type === 'agent' && h.tokenError" class="error small" role="alert">{{ h.tokenError }}</p>
          <p v-else-if="h.type === 'agent' && !h.tokenSet" class="error small" role="alert">No API token is stored for this host; edit it and enter one.</p>
          <p v-if="h.type === 'agent' && h.transportError" class="error small" role="alert">{{ h.transportError }}</p>
          <p v-if="hostTestResults[h.id]" :class="hostTestResults[h.id].ok ? 'muted small' : 'error'" role="status">
            {{ hostTestResults[h.id].ok ? '✓' : '✕' }} {{ hostTestResults[h.id].message }}
          </p>
          <div class="modal-actions">
            <button class="small-btn" :disabled="testingHostId === h.id" @click="testHostConnection(h.id)">
              {{ testingHostId === h.id ? 'Testing…' : 'Test connection' }}
            </button>
            <button class="small-btn" :disabled="saving" @click="startEditHost(h)">Edit</button>
            <confirm-button label="Remove" hint="Stops monitoring this host and deletes it from the config" :disabled="saving" @confirm="removeHost(h.id)"></confirm-button>
          </div>
        </template>
      </div>

      <h4 class="appearance-heading">Add a host</h4>
      <div class="view-toggle host-type-switch" role="group" aria-label="Host type">
        <button type="button" :class="{ active: newHost.type === 'docker' }" :aria-pressed="String(newHost.type === 'docker')" @click="newHost.type = 'docker'; clearDraftResult('new')">Docker CLI (local/SSH/socket)</button>
        <button type="button" :class="{ active: newHost.type === 'agent' }" :aria-pressed="String(newHost.type === 'agent')" @click="newHost.type = 'agent'; clearDraftResult('new')">OpenDockWatch agent (API)</button>
      </div>
      <label class="modal-field">
        ID
        <input type="text" v-model="newHost.id" placeholder="prod" />
      </label>
      <label class="modal-field">
        Display name (optional)
        <input type="text" v-model="newHost.name" placeholder="Production" />
      </label>
      <template v-if="newHost.type === 'agent'">
        <label class="modal-field">
          Address (IP or domain name)
          <input type="text" v-model="newHost.address" placeholder="edge-01.example.com" @input="clearDraftResult('new')" />
        </label>
        <label class="modal-field">
          Port
          <input type="number" min="1" max="65535" v-model="newHost.port" :placeholder="String(defaultPortFor(newHost.https))" @input="clearDraftResult('new')" />
        </label>
        <label class="checkbox-label">
          <input type="checkbox" v-model="newHost.https" @change="onHttpsToggle(newHost, 'new', $event.target.checked)" /> Use HTTPS
        </label>
        <label v-if="!newHost.https" class="checkbox-label">
          <input type="checkbox" v-model="newHost.allowInsecure" @change="clearDraftResult('new')" /> Allow plain HTTP (trusted network only)
        </label>
        <p v-if="!newHost.https" class="host-insecure-note small" role="note">Warning: plain HTTP sends the API token unencrypted. Tick the box only on a network you trust; otherwise use HTTPS behind a reverse proxy.</p>
        <label class="modal-field">
          API token
          <input type="password" autocomplete="new-password" v-model="newHost.token" placeholder="odw_…" @input="clearDraftResult('new')" />
        </label>
        <p v-if="hostTestResults.new" :class="hostTestResults.new.ok ? 'muted small' : 'error'" role="status">
          {{ hostTestResults.new.ok ? '✓' : '✕' }} {{ hostTestResults.new.message }}
        </p>
      </template>
      <label v-else class="modal-field">
        Docker host (blank = local socket)
        <input type="text" v-model="newHost.dockerHost" placeholder="ssh://deploy@prod.example.com" />
      </label>
      <div class="modal-actions">
        <button :disabled="!canAdd" @click="addHost">Add host</button>
        <button v-if="newHost.type === 'agent'" class="small-btn" :disabled="testingHostId === 'new' || !canTestNew" @click="testDraft('new')">
          {{ testingHostId === 'new' ? 'Testing…' : 'Test connection' }}
        </button>
      </div>
    </div>
  `,
};
