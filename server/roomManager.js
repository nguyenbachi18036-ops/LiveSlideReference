'use strict';
/**
 * Room state: in-memory, ghi ra JSON (debounce) để chống mất dữ liệu khi server/trình duyệt reload.
 * Trạng thái runtime (ai đang online, ai đang share) KHÔNG được ghi file.
 */
const fs = require('fs');
const path = require('path');

const STATUS = { WAITING: 'waiting', CHECKING: 'checking', ONAIR: 'onair' };
const SOURCES = ['webrtc', 'file', 'link'];

class RoomManager {
  constructor(file) {
    this.file = file;
    this.state = { teams: [], ticker: '', previewTeamId: null, programScene: null, look: defaultLook() };
    // runtime
    this.members = new Map(); // teamId -> Set(connId)
    this.sharers = new Map(); // teamId -> connId
    this._saveTimer = null;
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.state = Object.assign(this.state, raw);
    } catch {
      // Lần chạy đầu: tạo 2 đội mẫu (đổi/xóa trong Operator Dashboard)
      this.addTeam('Đội 01', '1234');
      this.addTeam('Đội 02', '5678');
    }
    for (const t of this.state.teams) normalizeTeam(t);
    this.state.look = { ...defaultLook(), ...(this.state.look || {}) };
    this.save(true);
  }

  save(now = false) {
    clearTimeout(this._saveTimer);
    const write = () => {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      fs.renameSync(tmp, this.file); // ghi nguyên tử
    };
    if (now) write();
    else this._saveTimer = setTimeout(write, 300);
  }

  team(id) {
    return this.state.teams.find((t) => t.id === id) || null;
  }

  addTeam(name, pin) {
    name = String(name || '').trim().slice(0, 60);
    pin = String(pin || '').trim();
    if (!name) throw new Error('Thiếu tên đội');
    if (!/^\d{4}$/.test(pin)) throw new Error('PIN phải gồm 4 chữ số');
    let base = slugify(name) || 'doi';
    let id = base;
    for (let i = 2; this.team(id); i++) id = `${base}-${i}`;
    const t = normalizeTeam({ id, name, pin });
    this.state.teams.push(t);
    this.save();
    return t;
  }

  updateTeam(id, { name, pin }) {
    const t = this.team(id);
    if (!t) throw new Error('Không tìm thấy đội');
    if (name !== undefined) {
      name = String(name).trim().slice(0, 60);
      if (!name) throw new Error('Thiếu tên đội');
      t.name = name;
    }
    if (pin !== undefined) {
      if (!/^\d{4}$/.test(String(pin))) throw new Error('PIN phải gồm 4 chữ số');
      t.pin = String(pin);
    }
    this.save();
    return t;
  }

  removeTeam(id) {
    this.state.teams = this.state.teams.filter((t) => t.id !== id);
    if (this.state.previewTeamId === id) this.state.previewTeamId = null;
    if (this.state.programScene?.teamId === id) this.state.programScene = null;
    this.members.delete(id);
    this.sharers.delete(id);
    this.save();
  }

  moveTeam(id, dir) {
    const arr = this.state.teams;
    const i = arr.findIndex((t) => t.id === id);
    const j = i + (dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= arr.length) return;
    [arr[i], arr[j]] = [arr[j], arr[i]];
    this.save();
  }

  // ---- members / sharing (runtime) ----
  addMember(teamId, connId) {
    if (!this.members.has(teamId)) this.members.set(teamId, new Set());
    this.members.get(teamId).add(connId);
  }
  removeConn(connId) {
    let changed = false;
    for (const set of this.members.values()) if (set.delete(connId)) changed = true;
    for (const [teamId, cid] of this.sharers) {
      if (cid === connId) {
        this.sharers.delete(teamId);
        changed = true;
      }
    }
    return changed;
  }
  online(teamId) {
    return this.members.get(teamId)?.size || 0;
  }

  // ---- operator actions ----
  knock(teamId) {
    const t = this.team(teamId);
    if (!t) return null;
    // Đội trước đó đang "kiểm tra" (không phải on-air) trở về "chờ"
    for (const o of this.state.teams) {
      if (o.id !== teamId && o.status === STATUS.CHECKING) o.status = STATUS.WAITING;
    }
    if (t.status !== STATUS.ONAIR) t.status = STATUS.CHECKING;
    this.state.previewTeamId = teamId;
    this.save();
    return t;
  }

  pushProgram(scene) {
    const prevId = this.state.programScene?.teamId || null;
    const nextId = scene?.teamId || null;
    if (nextId && !this.team(nextId)) throw new Error('Đội không tồn tại');
    for (const t of this.state.teams) {
      if (t.id === nextId) t.status = STATUS.ONAIR;
      else if (t.status === STATUS.ONAIR) t.status = t.id === this.state.previewTeamId ? STATUS.CHECKING : STATUS.WAITING;
    }
    this.state.programScene = scene ? { ...scene, at: Date.now() } : null;
    this.save();
    return { prevId, nextId };
  }

  setStatus(teamId, status) {
    const t = this.team(teamId);
    if (t && Object.values(STATUS).includes(status)) {
      t.status = status;
      this.save();
    }
  }

  switchSource(teamId, source) {
    const t = this.team(teamId);
    if (!t || !SOURCES.includes(source)) return null;
    t.activeSource = source;
    this.save();
    return t;
  }

  setPage(teamId, page) {
    const t = this.team(teamId);
    if (!t) return null;
    page = Math.max(1, Math.floor(Number(page) || 1));
    if (t.pageCount) page = Math.min(page, t.pageCount);
    t.page = page;
    this.save();
    return t;
  }

  setPageCount(teamId, n) {
    const t = this.team(teamId);
    if (!t) return;
    t.pageCount = Math.max(0, Math.floor(Number(n) || 0));
    if (t.pageCount && t.page > t.pageCount) t.page = t.pageCount;
    this.save();
  }

  setFile(teamId, file) {
    const t = this.team(teamId);
    if (!t) return null;
    const old = t.assets.file;
    t.assets.file = file;
    t.page = 1;
    t.pageCount = 0;
    t.assetsVersion = Date.now();
    this.save();
    return old;
  }

  setLink(teamId, link) {
    const t = this.team(teamId);
    if (!t) return;
    t.assets.link = link;
    t.assetsVersion = Date.now();
    this.save();
  }

  setTicker(text) {
    this.state.ticker = String(text || '').slice(0, 300);
    this.save();
  }

  // ---- giao diện Program: ảnh chờ, ảnh nền, đổ bóng, độ sáng nền ----
  setLookImage(kind, info) {
    const key = kind === 'waiting' ? 'waitingImage' : 'sceneBg';
    const old = this.state.look[key];
    this.state.look[key] = info;
    this.save();
    return old;
  }

  setLook({ shadow, bgBrightness, bgBlur }) {
    const clamp = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Math.round(Number(v)))) : d);
    const l = this.state.look;
    if (shadow !== undefined) l.shadow = clamp(shadow, 0, 100, l.shadow);
    if (bgBrightness !== undefined) l.bgBrightness = clamp(bgBrightness, 0, 150, l.bgBrightness);
    if (bgBlur !== undefined) l.bgBlur = clamp(bgBlur, 0, 40, l.bgBlur ?? 0);
    this.save();
  }

  resetAfterEvent() {
    for (const t of this.state.teams) {
      t.assets = { file: null, link: null };
      t.activeSource = 'webrtc';
      t.page = 1;
      t.pageCount = 0;
      t.status = STATUS.WAITING;
    }
    this.state.previewTeamId = null;
    this.state.programScene = null;
    this.state.ticker = '';
    this.save(true);
  }

  // ---- views ----
  teamView(t, { withPin = false, withAssets = false } = {}) {
    const v = {
      id: t.id,
      name: t.name,
      status: t.status,
      online: this.online(t.id),
      sharing: this.sharers.has(t.id),
      hasBackup: !!(t.assets.file || t.assets.link),
      activeSource: t.activeSource,
      page: t.page,
      pageCount: t.pageCount,
    };
    if (withAssets) {
      v.assets = t.assets;
      v.assetsVersion = t.assetsVersion;
      v.sharerId = this.sharers.get(t.id) || null;
    }
    if (withPin) v.pin = t.pin;
    return v;
  }

  viewFor(role, teamId) {
    const s = this.state;
    const full = role === 'operator' || role === 'program';
    return {
      ticker: s.ticker,
      teams: s.teams.map((t) =>
        this.teamView(t, { withPin: role === 'operator', withAssets: full || t.id === teamId })
      ),
      previewTeamId: full ? s.previewTeamId : undefined,
      programScene: full ? s.programScene : undefined,
      look: full ? s.look : undefined,
      programTeamId: s.programScene?.teamId || null,
    };
  }
}

function defaultLook() {
  // shadow: 0 = tắt, 1–100 = độ đậm; bgBrightness: % độ sáng ảnh nền (100 = giữ nguyên)
  // bgBlur: độ mờ ảnh nền, px tính theo khung 1920 px (0 = không mờ)
  return { waitingImage: null, sceneBg: null, shadow: 0, bgBrightness: 100, bgBlur: 0 };
}

function normalizeTeam(t) {
  t.status = Object.values(STATUS).includes(t.status) ? t.status : STATUS.WAITING;
  t.assets = t.assets || { file: null, link: null };
  t.activeSource = SOURCES.includes(t.activeSource) ? t.activeSource : 'webrtc';
  t.page = t.page || 1;
  t.pageCount = t.pageCount || 0;
  t.assetsVersion = t.assetsVersion || 0;
  return t;
}

function slugify(s) {
  return String(s)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
}

module.exports = { RoomManager, STATUS, SOURCES };
