'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ManagerStore } = require('./manager-store.cjs');
const { Scheduler } = require('./scheduler.cjs');
const { Reviews, reviewPlan } = require('./reviews.cjs');
const { WechatNotifications, reviewNotice } = require('./wechat-notifications.cjs');
const { DesktopIntegration } = require('./desktop-integration.cjs');
const { WINDOWS } = require('./schedule-logic.cjs');

const date = '2026-12-12';
const opening = Date.parse('2026-12-05T09:00:00+08:00');
const vault = { protect: async s => 'mock:' + s, unprotect: async s => s.slice(5) };

async function fixture({ devices, newAccountError, controlReviewRows } = {}) {
  const base = path.resolve(__dirname, '../work/tests');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'v312-'));
  const store = new ManagerStore(root, vault);
  const a = await store.saveAccount({ username:'mock-old', password:'fixture-only', owner:'原账号' });
  const b = await store.saveAccount({ username:'mock-new', password:'fixture-only', owner:'新账号' });
  store.setWindows(WINDOWS.map(w => ({ id:w.id, enabled:w.id==='w1' })));
  if (devices) store.setEquipments(devices);
  store.setAssignment(date, 'w1', a.id, store.assignmentView(date).revision);
  store.data.config.catchUpEnabled = false;
  store.setReviewPolicy({ retryIntervalSeconds: 17 });
  let now = opening + 15 * 60000;
  const prepared = [], saved = [], reviewed = [];
  const worker = {
    prepare: async job => {
      prepared.push([job.accountId, job.equipment.equipmentId]);
      if (newAccountError && job.accountId === b.id) throw new Error(newAccountError);
      return {};
    },
    commit: async (job, beforeSave) => {
      beforeSave();
      saved.push([job.accountId, job.equipment.equipmentId]);
      return { status:'created', reservationId:'fixture-confirmed' };
    },
    close: async () => {},
  };
  const clock = () => now;
  const scheduler = new Scheduler(store, worker, clock);
  const reviews = new Reviews(store, root, {
    clock,
    components: async () => {
      if (controlReviewRows instanceof Error) throw controlReviewRows;
      return controlReviewRows?.() || [];
    },
    bookingApi: { preflightBooking: async () => assert.fail('review must only query after a change') },
  });
  reviews.session = async ({ account }) => {
    reviewed.push(account.id);
    return { page:{ locator:() => ({ getAttribute:async () => '/profile/index.' + (account.id===a.id ? 11 : 22) }) } };
  };
  store.onJob = job => reviews.observe(job);
  store.setEnabled(true, now);
  scheduler.externalJobBusy = id => reviews.pending.has(id);
  scheduler.externalBusy = id => reviews.isAccountBusy(id);
  const jobs = scheduler.plan(1, false, '2026-12-05').filter(j => j.releaseAt === opening);
  const write = (job, patch) => store.job(job, { ...job, accountUsername:a.username, ...patch });
  const switchAccount = () => store.setAssignment(date, 'w1', b.id, store.assignmentView(date).revision);
  const tick = async () => { await scheduler.tick(); await scheduler.idle(); };
  return { a,b,store,root,scheduler,reviews,jobs,write,switchAccount,tick,prepared,saved,reviewed,clock,time:t=>now=t };
}

test('existing failed slots retry with the saved replacement account past the opening window', async () => {
  const f = await fixture({ devices:[{ equipmentId:37,equipmentName:'设备甲' }, { equipmentId:51,equipmentName:'设备乙' }] });
  try {
    for (const job of f.jobs) f.write(job, {
      status:'failed', message:'账号无预约资格', timeline:[{ step:'prepare_start', at:opening }],
      recovery:{ state:'waiting', nextAt:f.clock()+300000, phase:'prepare' },
    });
    await f.tick();
    assert.deepEqual(f.prepared, []);
    f.switchAccount();
    for (let i=0; i<6; i++) await f.tick();
    assert.deepEqual(f.prepared, [[f.b.id,37],[f.b.id,51]]);
    assert.deepEqual(f.saved, f.prepared);
    for (const job of f.jobs) {
      const current = f.store.data.jobs[job.id];
      assert.equal(current.status, 'success');
      assert.equal(current.accountId, f.b.id);
      assert.equal(current.previousAccountAttempts[0].accountId, f.a.id);
      assert.equal(current.previousAccountAttempts[0].message, '账号无预约资格');
      assert.equal(current.timeline[0].step, 'account_reassigned');
    }
  } finally { await f.reviews.close(); }
});

test('confirmed and elapsed slots skip account replacement', async () => {
  const f = await fixture();
  try {
    const [job] = f.jobs;
    f.write(job, { status:'success', reservationId:'booked', savingAt:opening });
    f.switchAccount();
    await f.tick();
    assert.equal(f.store.data.jobs[job.id].accountId, f.a.id);
    assert.equal(f.store.data.jobs[job.id].reservationId, 'booked');
    f.write(job, { status:'failed', reservationId:undefined, savingAt:null });
    f.time(Date.parse(date+'T'+job.start+':00+08:00'));
    await f.tick();
    assert.equal(f.store.data.jobs[job.id].accountId, f.a.id);
    assert.deepEqual(f.saved, []);
  } finally { await f.reviews.close(); }
});

test('an old manual-review record is checked by the replacement, then an empty calendar permits a new attempt', async () => {
  const f = await fixture();
  try {
    const [job] = f.jobs;
    f.write(job, {
      status:'needs_review', message:'保存请求超时', savingAt:opening,
      timeline:[{ step:'save_request', at:opening }],
      review:{ protocol:3, state:'failed', stage:'finished', autoAttempts:3, manualRequired:true },
    });
    f.switchAccount();
    await f.tick();
    assert.deepEqual(f.prepared, []);
    await f.reviews.tick();
    const reviewed = f.store.data.jobs[job.id];
    assert.deepEqual(f.reviewed, [f.b.id]);
    assert.equal(reviewed.status, 'failed');
    assert.equal(reviewed.review.outcome, 'not_booked');
    assert.equal(reviewed.savingAt, opening);
    await f.tick();
    await f.tick();
    assert.deepEqual(f.saved, [[f.b.id,job.equipment.equipmentId]]);
    assert.equal(f.store.data.jobs[job.id].previousAccountAttempts[0].savingAt, opening);
    assert.equal(f.store.data.jobs[job.id].previousAccountAttempts[0].originalFailureMessage, '保存请求超时');
  } finally { await f.reviews.close(); }
});

test('the original booking remains authoritative when the replacement account finds it', async () => {
  let rows;
  const f = await fixture({ controlReviewRows:()=>rows });
  try {
    const [job] = f.jobs;
    require('./site-identity.cjs').recordIdentity(f.store, f.a.id, '11');
    const plan = reviewPlan(job);
    rows = [{ id:77, dtStart:plan.start, dtEnd:plan.end, content:'<a href="/profile/index.11">original</a>' }];
    f.write(job, { status:'needs_review', savingAt:opening, message:'保存响应丢失' });
    f.switchAccount();
    await f.reviews.tick();
    await f.tick();
    assert.equal(f.store.data.jobs[job.id].status, 'already_exists');
    assert.equal(f.store.data.jobs[job.id].accountId, f.a.id);
    assert.equal(f.store.data.jobs[job.id].reservationId, 77);
    assert.deepEqual(f.saved, []);
  } finally { await f.reviews.close(); }
});

test('failed calendar queries keep the save unresolved and never start a replacement', async () => {
  const f = await fixture({ controlReviewRows:new Error('网站查询超时') });
  try {
    const [job] = f.jobs;
    f.write(job, { status:'needs_review', savingAt:opening, message:'保存响应丢失' });
    f.switchAccount();
    await f.reviews.tick();
    f.time(f.store.data.jobs[job.id].review.nextAt);
    await f.reviews.tick();
    await f.tick();
    const current = f.store.data.jobs[job.id];
    assert.equal(current.status, 'needs_review');
    assert.equal(current.review.manualRequired, true);
    assert.match(current.review.message, /无法确认预约结果.*网站查询超时/);
    assert.deepEqual(f.reviewed, [f.b.id,f.b.id]);
    assert.deepEqual(f.saved, []);
  } finally { await f.reviews.close(); }
});

test('an empty final calendar produces an explicit failure even without an account change', async () => {
  const f = await fixture();
  try {
    const [job] = f.jobs;
    f.store.setReviewRebookEnabled(false);
    f.write(job, { status:'needs_review', savingAt:opening, message:'保存请求超时' });
    await f.reviews.tick();
    f.time(f.store.data.jobs[job.id].review.nextAt);
    await f.reviews.tick();
    const current = f.store.data.jobs[job.id];
    assert.equal(current.status, 'failed');
    assert.equal(current.review.manualRequired, false);
    assert.match(current.message, /预约失败.*时段空闲/);
    assert.match(reviewNotice(current).title, /预约失败/);
    assert.equal(current.originalFailureMessage, '保存请求超时');
  } finally { await f.reviews.close(); }
});

test('a rejected replacement produces a separate failure with the new account and actual reason', async () => {
  const f = await fixture({ newAccountError:'账号没有预约权限' });
  const pushed = [], windows = [];
  const notifications = new WechatNotifications(f.root, vault, async (_url, options) => {
    const params = new URLSearchParams(options.body);
    pushed.push([params.get('title'), params.get('desp')]);
    return new Response('{"code":0}');
  });
  const desktop = new DesktopIntegration({
    app:{ getLoginItemSettings:() => ({}) }, dataRoot:f.root,
    sendNotification:notice=>windows.push(notice), show:()=>{},
  });
  try {
    await notifications.update({ enabled:true, key:'SCT_fixture-notification' });
    f.store.onJob = job => {
      const record = f.reviews.observe(job);
      desktop.notify(record);
      notifications.enqueue(record);
    };
    const [job] = f.jobs;
    f.write(job, { status:'failed', message:'账号密码错误' });
    desktop.flush();
    f.switchAccount();
    await f.tick();
    await f.tick();
    await notifications.idle();
    desktop.flush();
    assert.equal(f.store.data.jobs[job.id].status, 'failed');
    assert.equal(f.store.data.jobs[job.id].accountId, f.b.id);
    assert.equal(pushed.length, 2);
    assert.match(pushed[1][0], /预约失败/);
    assert.match(pushed[1][1], /新账号[\s\S]*账号没有预约权限/);
    assert.equal(windows.length, 2);
    assert.match(windows[1].content, /账号没有预约权限/);
    assert.deepEqual(f.saved, []);
  } finally {
    desktop.dispose();
    await f.reviews.close();
    await notifications.close();
  }
});
