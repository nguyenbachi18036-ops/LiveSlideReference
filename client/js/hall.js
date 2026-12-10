import Alpine from '/vendor/alpine.js';
import { Socket } from './ws.js';
import { api, STATUS_LABEL, teamTokenKey } from './common.js';

Alpine.data('hall', () => ({
  state: { teams: [], ticker: '' },
  online: false,
  sel: null,
  pin: '',
  userName: localStorage.getItem('hs_name') || '',
  error: '',
  busy: false,

  init() {
    const sock = new Socket({ role: 'hall' });
    sock.on('connection', (v) => (this.online = v));
    sock.on('room:state_update', (m) => {
      this.state = m.state;
      // mở sẵn modal nếu được chuyển về từ /room/:id (?team=…)
      const want = new URLSearchParams(location.search).get('team');
      if (want && !this.sel) {
        const t = this.state.teams.find((x) => x.id === want);
        if (t) this.open(t);
        history.replaceState(null, '', '/');
      }
    });
  },
  label: (s) => STATUS_LABEL[s] || s,
  open(t) {
    // đã có token hợp lệ trên máy này → vào thẳng
    if (localStorage.getItem(teamTokenKey(t.id)) && this.userName) return (location.href = '/room/' + t.id);
    this.sel = t;
    this.pin = '';
    this.error = '';
    this.$nextTick(() => (this.userName ? this.$refs.pin.focus() : null));
  },
  async join() {
    this.busy = true;
    this.error = '';
    try {
      const { token } = await api(`/api/teams/${this.sel.id}/join`, { method: 'POST', body: { pin: this.pin } });
      localStorage.setItem(teamTokenKey(this.sel.id), token);
      localStorage.setItem('hs_name', this.userName.trim());
      location.href = '/room/' + this.sel.id;
    } catch (e) {
      this.error = e.message;
    } finally {
      this.busy = false;
    }
  },
}));

Alpine.start();
