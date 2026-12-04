'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { BookingClock } = require('./booking-clock.cjs');
const { Scheduler } = require('./scheduler.cjs');
const { Reviews } = require('./reviews.cjs');

const midnight = Date.parse('2026-12-04T00:00:00+08:00');
const root = path.resolve(__dirname, '..', 'work', 'tests');
fs.mkdirSync(root, {recursive:true});
function clockFile() {
  return path.join(fs.mkdtempSync(path.join(root, 'booking-clock-')), 'booking-clock.json');
}

test('calibrates once per Beijing date and schedules the next check at midnight', async () => {
  const file = clockFile();
  let wall = midnight - 400;
  let queries = 0;
  const options = {wall:()=>wall, sample:async()=>{queries++;return -600;}};
  const clock = new BookingClock(file, options);
  assert.equal(await clock.syncIfDue(), true);
  assert.equal(clock.now(), midnight - 1000);
  assert.equal(clock.nextCheckDelay(), 1000);
  assert.equal(await clock.syncIfDue(), false);
  assert.equal(queries, 1);
  wall = midnight + 599;
  assert.equal(clock.nextCheckDelay(), 1);
  assert.equal(await clock.syncIfDue(), false);
  wall = midnight + 600;
  assert.equal(await clock.syncIfDue(), true);
  const reopened = new BookingClock(file, options);
  assert.equal(reopened.now(), midnight);
  assert.equal(await reopened.syncIfDue(), false);
  assert.equal(queries, 2);
});

test('an offline midnight keeps the last valid calibration and retries on recovery', async () => {
  const file = clockFile();
  let wall = midnight - 30000, ticks = 0, online = true, queries = 0;
  const clock = new BookingClock(file, {wall:()=>wall, monotonic:()=>ticks, sample:async()=>{
    queries++;
    if (!online) throw new Error('offline');
    return queries === 1 ? -200 : 50;
  }});
  assert.equal(await clock.syncIfDue(), true);
  wall = midnight + 300;
  online = false;
  assert.equal(await clock.syncIfDue(), false);
  assert.equal(clock.now(), midnight + 100);
  assert.equal(clock.nextCheckDelay(), 60000);
  ticks = 59999;
  assert.equal(await clock.syncIfDue(), false);
  online = true;
  ticks = 60000;
  assert.deepEqual(await Promise.all([clock.syncIfDue(),clock.syncIfDue()]), [true,true]);
  assert.equal(queries, 3);
  assert.equal(clock.now(), midnight + 350);
});

test('a late error during the opening retry sequence ends the scheduled job without a network recovery attempt', async () => {
  const useAt = Date.parse('2026-12-10T09:00:00+08:00');
  const releaseAt = Date.parse('2026-12-03T09:30:00+08:00');
  const job = {id:'slot', date:'2026-12-10', start:'09:00', releaseAt};
  let now = releaseAt;
  const record = {};
  const store = {
    data:{config:{enabled:true,graceSeconds:60},jobs:{slot:record}},
    job:(_job, change)=>Object.assign(record, change),
    event:()=>{},
  };
  const worker = {commit:async(_job, _beforeSave, timing)=>{
    assert.equal(timing.deadline(), releaseAt + 60000);
    timing.onOpeningRetry();
    now += 65000;
    assert.equal(timing.deadline(), useAt);
    timing.beforeAction();
    throw new Error('network timeout');
  }};
  const scheduler = new Scheduler(store, worker, ()=>now);
  scheduler.assignmentMatches=()=>true;
  scheduler.deferRecovery=()=>assert.fail('unexpected network recovery');
  scheduler.retry=()=>assert.fail('unexpected task retry');
  await scheduler.commit(job);
  assert.equal(record.status, 'failed');
  assert.equal(record.message, 'network timeout');
});

test('the scheduled review honors the rebooking setting for an explicit connection failure after opening retry', async () => {
  const releaseAt = Date.parse('2026-12-04T17:00:00+08:00');
  const job = {id:'slot', date:'2026-12-11', start:'16:30', end:'17:00', releaseAt};
  const connectionFailure = Object.assign(new Error('连接预约服务器失败，请稍后再试'), {code:'BOOKING_SERVER_CONNECTION_FAILED'});
  const unconfirmed = new Error('保存结果未确认，页面提示：预约等待');
  for (const [error, enabled, protocol] of [[connectionFailure, true, 3], [connectionFailure, false, 2], [unconfirmed, true, 2]]) {
    const record = {...job};
    const store = {
      data: {config:{enabled:true, graceSeconds:60, reviewRebookEnabled:enabled}, jobs:{slot:record}},
      job: (_job, change) => Object.assign(record, change),
      event: () => {},
    };
    const clock = () => releaseAt + 7500;
    const worker = {commit: async (_job, beforeSave, timing) => {
      timing.onOpeningRetry();
      await beforeSave();
      assert.equal(record.readOnlyReview, true);
      throw error;
    }};
    const scheduler = new Scheduler(store, worker, clock);
    scheduler.assignmentMatches = () => true;
    await scheduler.commit(job);
    assert.equal(record.status, 'needs_review');
    assert.equal(record.savingAt, clock());
    assert.equal(record.readOnlyReview, error === unconfirmed);
    Reviews.prototype.observe.call({store, clock, nudge() {}}, record);
    assert.equal(record.review.protocol, protocol);
  }
});
