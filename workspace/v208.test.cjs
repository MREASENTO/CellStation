'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ManagerStore } = require('./manager-store.cjs');
const { Scheduler, RECOVERY_INTERVAL } = require('./scheduler.cjs');
const { Reviews } = require('./reviews.cjs');
const { DesktopIntegration } = require('./desktop-integration.cjs');
const { fakeSession } = require('./batch-session-fixture.cjs');

const base = path.resolve(__dirname, '../work/tests');
fs.mkdirSync(base, { recursive: true });
const vault = { protect: async text => 'dummy:' + text, unprotect: async text => text.slice(6) };

async function fixture() {
  const root = fs.mkdtempSync(path.join(base, 'v208-'));
  const store = new ManagerStore(root, vault);
  await store.saveAccount({ username: 'fixture', password: 'dummy', enabled: true });
  const clock = { now: Date.parse('2026-11-28T08:58:30+08:00') };
  const now = () => clock.now;
  store.setEnabled(true, now());
  store.setCatchUpEnabled(false);
  const worker = { prepare: async () => ({}), releaseSession: async () => {}, close: async () => {} };
  const scheduler = new Scheduler(store, worker, now);
  const [job, next] = scheduler.plan(1);
  return { root, store, now, clock, worker, scheduler, job, next };
}

async function tick(scheduler) {
  await scheduler.tick();
  await scheduler.idle();
}

test('captcha exhaustion during prewarm stays pending across restart and notifies once at opening', async () => {
  const { root, store, now, clock, worker, scheduler, job } = await fixture();
  const notifications = [];
  const desktop = new DesktopIntegration({
    app: { getLoginItemSettings: () => ({ launchItems: [] }) },
    dataRoot: root, clock: now, sendNotification: message => notifications.push(message),
  });
  const exhausted = Object.assign(new Error('验证码刷新次数已用完，最后一次登录超时'), {
    code: 'CAPTCHA_RETRIES_EXHAUSTED', retryable: false, diagnosticId: 'fixture-diagnostic',
  });
  let prepares = 0;
  worker.prepare = async () => { prepares++; throw exhausted; };
  store.onJob = record => desktop.notify(record);
  try {
    await tick(scheduler);
    assert.equal(store.data.jobs[job.id].status, 'prewarm_wait');
    assert.equal(store.data.jobs[job.id].diagnosticId, exhausted.diagnosticId);
    assert.ok(store.data.jobs[job.id].timeline.some(step => step.step === 'prewarm_incomplete'));

    const restored = new ManagerStore(root, vault);
    restored.onJob = record => desktop.notify(record);
    const restarted = new Scheduler(restored, worker, now);
    clock.now = job.releaseAt - 1;
    await tick(restarted);
    desktop.flush();
    assert.equal(notifications.length, 0);
    assert.equal(restored.data.jobs[job.id].status, 'prewarm_wait');

    clock.now = job.releaseAt;
    await tick(restarted);
    await tick(restarted);
    desktop.flush();
    assert.equal(notifications.length, 1);
    assert.equal(restored.data.jobs[job.id].status, 'failed');
    assert.equal(restored.data.jobs[job.id].savingAt, undefined);
    assert.equal(prepares, 1);
  } finally {
    desktop.dispose();
  }
});

test('prewarm outage becomes eligible for five-minute recovery at opening and preserves the original wait', async () => {
  const { store, clock, worker, scheduler, job } = await fixture();
  store.setRetryPolicy({ taskRetries: 0, captchaRetries: 2 });
  let saves = 0;
  worker.prepare = async () => { throw new Error('network timeout while reading calendar'); };
  const failedAt = clock.now;
  await tick(scheduler);
  const pending = store.data.jobs[job.id];
  assert.equal(pending.status, 'prewarm_wait');
  assert.equal(pending.recovery, undefined);

  clock.now = job.releaseAt;
  await tick(scheduler);
  const recovery = store.data.jobs[job.id].recovery;
  assert.equal(recovery.state, 'waiting');
  assert.equal(recovery.nextAt, failedAt + RECOVERY_INTERVAL);

  worker.prepare = async () => ({});
  worker.commit = async (record, beforeSave) => {
    assert.equal(record.id, job.id);
    await beforeSave();
    saves++;
    return { status: 'created', confirmedAt: clock.now };
  };
  clock.now = recovery.nextAt;
  await tick(scheduler);
  await tick(scheduler);
  assert.equal(store.data.jobs[job.id].status, 'success');
  assert.equal(saves, 1);
});

test('a clock correction before the final save returns the job to the schedule and keeps it pending', async () => {
  const { store, clock, worker, scheduler, job } = await fixture();
  let saves = 0;
  worker.commit = async (_job, beforeSave) => {
    clock.now = job.releaseAt - 1;
    await beforeSave();
    saves++;
  };
  await tick(scheduler);
  clock.now = job.releaseAt;
  await tick(scheduler);
  assert.equal(store.data.jobs[job.id].status, 'queued');
  assert.equal(store.data.jobs[job.id].savingAt, undefined);
  assert.equal(saves, 0);
});

test('early single and batch rebooking leave the existing result intact while an open slot can still be booked', async () => {
  const { root, store, now, clock, job, next } = await fixture();
  clock.now = next.releaseAt - 1;
  const originalReview = { protocol: 3, state: 'waiting', stage: 'delayed', scheduledFrom: next.releaseAt, nextAt: next.releaseAt + 300000 };
  store.job(job, { status: 'failed', message: '模拟预约失败' });
  store.job(next, { status: 'needs_review', review: originalReview, message: '原结果待核对' });
  const unchanged = structuredClone(store.data.jobs[next.id]);
  let logins = 0, queries = 0, saves = 0;
  const reviews = new Reviews(store, root, { clock: now, bookingApi: {
    preflightBooking: async () => ({ alreadyExists: false, userId: '17' }),
    prepareBooking: async () => ({ alreadyExists: false }),
    commitBooking: async (_page, request, options) => {
      assert.equal(request.start, job.start);
      assert.equal(queries, 1);
      await options.beforeSave();
      saves++;
      return { status: 'created', reservationId: 'dummy', confirmedAt: now() };
    },
  } });
  reviews.session = async target => {
    logins++;
    const entry = fakeSession(target.account.id, target.rules.equipmentId);
    reviews.sessions.set(target.job.id, entry);
    return entry;
  };
  reviews.query = async () => { queries++; return { match: null }; };
  try {
    const reply = await reviews.rebook(next.id, randomUUID());
    assert.equal(reply.status, 'not_open');
    assert.equal(reply.releaseAt, next.releaseAt);
    assert.match(reply.message, /开放/);
    assert.equal(logins, 0);
    assert.deepEqual(store.data.jobs[next.id], unchanged);

    reviews.startBatch(job.date, randomUUID());
    await reviews.batchRebooking.promise;
    const batch = reviews.batchState();
    assert.equal(batch.booked, 1);
    assert.equal(batch.skipped, 1);
    assert.equal(batch.review, 0);
    assert.equal(logins, 1);
    assert.equal(saves, 1);
    assert.deepEqual(store.data.jobs[next.id], unchanged);
  } finally {
    await reviews.close();
  }
});
