'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAuth } = require('../auth');
const { createLiveKit } = require('../livekit');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-auth-'));
const make = (o = {}) => createAuth({ dataDir, operatorPassword: 'mat-khau', ...o });
const team = { id: 'doi-01', pin: '1234' };

test('token đúng loại thì qua, sai loại thì không', () => {
  const a = make();
  assert.ok(a.verifyOperator(a.operatorToken()));
  assert.ok(a.verifyProgram(a.operatorToken()));
  assert.ok(a.verifyProgram(a.programToken()));
  assert.ok(!a.verifyOperator(a.programToken()));
  assert.ok(a.verifyTeam(a.teamToken(team), team));
  assert.ok(!a.verifyOperator(a.teamToken(team)));
  for (const bad of ['', null, 'op', 'op.9999999999', 'op.9999999999.x', 'op.abc.x']) assert.ok(!a.verifyOperator(bad));
});

test('token hết hạn, bị sửa hạn, hoặc PIN / mật khẩu đã đổi thì bị từ chối', (t) => {
  const a = make({ sessionHours: 1, obsDays: 1 });
  const op = a.operatorToken();
  const pg = a.programToken();
  const tm = a.teamToken(team);
  const [k, exp, sig] = op.split('.');
  assert.ok(!a.verifyOperator(`${k}.${Number(exp) + 9999}.${sig}`));
  assert.ok(!a.verifyTeam(tm, { ...team, pin: '0000' }));
  assert.ok(!make({ operatorPassword: 'khac' }).verifyOperator(op));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 3600_000 });
  assert.ok(!a.verifyOperator(op));
  assert.ok(!a.verifyTeam(tm, team));
  assert.ok(a.verifyProgram(pg));
  t.mock.timers.tick(24 * 3600_000);
  assert.ok(!a.verifyProgram(pg));
});

test('MEDIA_ENGINE: tự chọn, ép p2p, thiếu khóa thì về p2p', () => {
  const lk = { LIVEKIT_URL: 'wss://x.livekit.cloud', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's'.repeat(32) };
  assert.equal(createLiveKit({}).engine, 'p2p');
  assert.equal(createLiveKit(lk).engine, 'livekit');
  assert.equal(createLiveKit({ ...lk, MEDIA_ENGINE: 'p2p' }).engine, 'p2p');
  assert.equal(createLiveKit({ MEDIA_ENGINE: 'livekit' }).engine, 'p2p');
});

test('token LiveKit: đội chỉ được phát màn hình, Program chỉ được xem', async () => {
  const lk = createLiveKit({ LIVEKIT_URL: 'wss://x.livekit.cloud', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's'.repeat(32) });
  const claims = async (c) => JSON.parse(Buffer.from((await lk.token(c)).token.split('.')[1], 'base64url'));
  const t = await claims({ id: 'abc', role: 'team', teamId: 'doi-01', name: 'An' });
  assert.equal(t.sub, 'team:doi-01:abc');
  assert.deepEqual(t.video.canPublishSources, ['screen_share', 'screen_share_audio']);
  assert.equal(t.video.canSubscribe, false);
  const p = await claims({ id: 'xyz', role: 'program', name: '' });
  assert.equal(p.video.canPublish, false);
  assert.equal(p.video.canSubscribe, true);
});
