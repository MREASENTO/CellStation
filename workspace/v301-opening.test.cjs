'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const testRoot = path.resolve(__dirname, '../work/tests');
fs.mkdirSync(testRoot, {recursive:true});
process.env.CELLSTATION_DATA_ROOT = fs.mkdtempSync(path.join(testRoot, 'opening-'));
const { preflightBooking, prepareBooking, commitBooking, selectSlot, bookWithOpeningRetry } = require('./reservation.cjs');
const { BrowserWorker } = require('./browser-worker.cjs');

const request = {date:'2026-12-10', start:'09:00', end:'09:30'};
const release = Date.parse('2026-12-03T09:30:00+08:00');
const targetStart = Date.parse('2026-12-10T09:00:00+08:00')/1000;
const targetEnd = targetStart+1800;
const weekStart = Date.parse('2026-12-07T00:00:00+08:00')/1000;
const rules = {
  equipmentId:37, equipmentName:'模拟设备', slotMinutes:30, remark:'cell',
  dailyWindows:[['08:30','10:30']], currentRequest:{outsideDailyWindowsAuthorized:false}, release:{advanceDays:7},
};

class CalendarPage extends EventEmitter {
  constructor({local=release, server=release, headers=true, age, openAlerts=[], saveAlerts=[], waitingText='', willConfirmSave=true} = {}) {
    super();
    Object.assign(this,{local,server,headers,age,openAlerts,saveAlerts,waitingText,willConfirmSave,opens:[],saves:[],reads:0,opened:false,saved:false});
    this.request = {get:async url=>{
      this.reads++;
      const initial = new URL(url).searchParams.get('start')==='0';
      const components = this.saved && initial ?
        [{id:19,dtStart:targetStart,dtEnd:targetEnd,content:'profile/index.17 cell'}] : [];
      return {
        ok:()=>true, url:()=>url,
        headers:()=>({
          ...(this.headers ? {date:new Date(this.server).toUTCString()} : {}),
          ...(this.age===undefined ? {} : {age:this.age}),
        }),
        json:async()=>({components}),
      };
    }};
  }
  url() { return 'https://example.test/cf/main/!equipments/equipment/index.37.reserv'; }
  isClosed() { return false; }
  options(extra={}) { return {rules, now:()=>this.local, ...extra}; }
  waitForTimeout(ms) { this.local+=ms; this.server+=ms; return Promise.resolve(); }
  async screenshot() {}
  getByText() { return {isVisible:async()=>this.opened}; }
  locator(selector) {
    if (selector==='table.calendar_week') return {getAttribute:async()=>`calendar_week datetime:${weekStart}`};
    if (selector.startsWith('table.calendar_week th')) {
      return {first:()=>({getAttribute:async()=> 'calendarid=7'})};
    }
    if (selector==='a.user') return {getAttribute:async()=>'/profile/index.17'};
    if (selector==='.hour_components .block_hover:visible') {
      return {count:async()=>1, evaluate:async()=>true, dispatchEvent:async()=>{
        this.opens.push({local:this.local, server:this.server});
        const alert = this.openAlerts.shift();
        if (alert) {
          this.emit('dialog',{type:()=> 'alert',message:()=>alert,dismiss:async()=>{}});
        } else this.opened=true;
      }};
    }
    if (selector==='.dialog_block:visible form') {
      const form = {
        filter:()=>form, count:async()=>Number(this.opened),
        evaluate:async()=>({
          values:{component_id:'0',dtstart:targetStart,dtend:targetEnd,calendar_id:'7',description:'cell'},
          start:request.date+' '+request.start+':00', end:request.date+' '+request.end+':00', calendarHeader:'calendarid=7',
        }),
        locator:name=>name==='input[name="save"]' ? {click:async()=>{
          this.saves.push({local:this.local, server:this.server});
          this.emit('request',{method:()=> 'POST',response:async()=>this.willConfirmSave?{
            finished:async()=>null,status:()=>200,url:()=>this.url(),
          }:null});
          const alert = this.saveAlerts.shift();
          if (alert) this.emit('dialog',{type:()=> 'alert',message:()=>alert,dismiss:async()=>{}});
          else if (!this.waitingText) this.saved=true;
        }} : {waitFor:()=>this.opened ? Promise.resolve() : new Promise(()=>{}),fill:async()=>{}},
      };
      return form;
    }
    if (selector==='.dialog_block:visible') {
      const text = visible => ({first:()=>({isVisible:async()=>visible})});
      const frame = {contentFrame:()=>({getByText:pattern=>text(pattern.test(this.waitingText))})};
      return {
        filter:()=>({getByText:()=>text(false), locator:()=>({all:async()=>this.waitingText ? [frame] : []})}),
        innerText:async()=>this.waitingText ? '预约等待' : '',
      };
    }
    return {};
  }
}

test('prewarm stays read-only and the first attempt uses the calibrated clock at the exact opening', async()=>{
  const page = new CalendarPage({local:release-90000,server:release-93000});
  const preview = await preflightBooking(page,request,page.options({allowBeforeRelease:true}));
  assert.equal(page.opens.length,0);
  page.local=release;
  page.server=release-3500;
  const steps=[];
  const prepared = await prepareBooking(page,request,page.options({
    preflight:preview,onStep:step=>steps.push(step),
  }));
  assert.ok(steps.includes('open_form'));
  assert.equal(page.opens.length,1);
  assert.deepEqual(page.opens,[{local:release,server:release-3500}]);
  assert.equal(page.saves.length,0);
  const booked = await commitBooking(page,request,page.options({expectedUserId:prepared.userId}));
  assert.equal(booked.status,'created');
  assert.equal(page.saves.length,1);
  assert.equal(page.saves[0].local,release);
});

test('even an explicit prewarm flag cannot open a form or save a future slot', async()=>{
  const page = new CalendarPage({local:release-1,server:release+10000});
  const options = page.options({allowBeforeRelease:true});
  await assert.rejects(prepareBooking(page,request,options),/尚未开放/);
  await assert.rejects(selectSlot(page,request.date,request.start,options),/尚未开放/);
  await assert.rejects(commitBooking(page,request,options),/尚未开放/);
  assert.deepEqual([page.reads,page.opens.length,page.saves.length],[0,0,0]);
});

test('missing or cached website Date headers have no effect on the opening clock', async()=>{
  for (const response of [{headers:false},{age:'30'}]) {
    const page=new CalendarPage({server:release-10000,...response});
    await prepareBooking(page,request,page.options());
    assert.equal(page.opens[0].local,release);
    assert.equal(page.opens.length,1);
  }
});

test('the calibrated clock is checked again after the save-state hook', async()=>{
  const page = new CalendarPage({local:release+7000,server:release+7000});
  await prepareBooking(page,request,page.options());
  await assert.rejects(commitBooking(page,request,page.options({beforeSave:()=>{page.local=release-1;}})),
    error=>error.code==='BOOKING_NOT_OPEN');
  assert.equal(page.saves.length,0);
});

test('opening and saving obey a later recorded release and a cancellation during the retry interval', async()=>{
  const savedRelease = release+10000;
  const page = new CalendarPage({local:release+7000,server:release+7000});
  await assert.rejects(prepareBooking(page,request,page.options({releaseAt:savedRelease})),error=>error.code==='BOOKING_NOT_OPEN');
  await assert.rejects(commitBooking(page,request,page.options({releaseAt:savedRelease})),error=>error.code==='BOOKING_NOT_OPEN');
  page.local=savedRelease;
  await prepareBooking(page,request,page.options({releaseAt:savedRelease}));
  assert.equal(page.opens[0].local,savedRelease);
  const waiting = new CalendarPage({openAlerts:['超出时间']});
  await assert.rejects(bookWithOpeningRetry(waiting,request,waiting.options({
    beforeAction:()=>{ if(waiting.local>release)throw new Error('模拟暂停'); },
  })),/模拟暂停/);
  assert.equal(waiting.opens.length,1);
  assert.equal(waiting.saves.length,0);
});

test('the scheduled worker retries only time rejections at five-second intervals through to a single success', async()=>{
  const page = new CalendarPage({server:release-12000,openAlerts:['此仪器创建预约的最早提前时间是 7天;', '超出时间']});
  const job = {...request,id:'mock-opening',accountId:'mock-account',releaseAt:release,
    equipment:{equipmentId:37,equipmentName:'模拟设备',bookingSchedule:null}};
  const worker = {
    sessions:new Map([[job.id,{page}]]), clock:()=>page.local,
    store:{data:{jobs:{},config:{enabled:true,graceSeconds:60,retryPolicy:{taskRetries:20}}}},
    identityOptions:()=>({}),capture:async()=>{},releaseSession:async()=>{},
    bookingApi:{
      preflightBooking:(p,r,o)=>preflightBooking(p,r,{...o,rules}),
      prepareBooking:(p,r,o)=>prepareBooking(p,r,{...o,rules}),
      commitBooking:(p,r,o)=>commitBooking(p,r,{...o,rules}),
    },
  };
  let beforeSaves=0,waits=0;
  const result=await BrowserWorker.prototype.commit.call(worker,job,()=>{beforeSaves++;},{onOpeningRetry:()=>{waits++;}});
  assert.equal(result.status,'created');
  assert.deepEqual(page.opens.map(action=>action.local-release),[0,5000,10000]);
  assert.equal(waits,2);
  assert.equal(beforeSaves,1);
  assert.equal(page.saves.length,1);
});

test('an occupied or expired opening response ends the five-second sequence', async()=>{
  for (const reason of ['目标时段已被占用','该时段已过期']) {
    const page=new CalendarPage({openAlerts:['提前7天才能预约',reason]});
    await assert.rejects(bookWithOpeningRetry(page,request,page.options()),error=>
      error.code==='WEBSITE_REJECTED' && error.websiteAlert===reason && error.openingRetryStopped);
    assert.deepEqual(page.opens.map(action=>action.local-release),[0,5000]);
    assert.equal(page.saves.length,0);
  }
});

test('a confirmed save rejection repeats only after proving the calendar still has no reservation', async()=>{
  const page=new CalendarPage({saveAlerts:['此仪器创建预约的最早提前时间是 7天']});
  let rejected=0;
  const result=await bookWithOpeningRetry(page,request,page.options({
    onSaveRejected:error=>{assert.equal(error.code,'WEBSITE_NOT_OPEN');rejected++;},
  }));
  assert.equal(result.status,'created');
  assert.equal(rejected,1);
  assert.equal(page.saves.length,2);
  assert.ok(page.saves[1].local-page.saves[0].local>=5000);
});

test('a timing alert with an unconfirmed save response does not authorize repeating the POST', async()=>{
  const page=new CalendarPage({saveAlerts:['超出时间'],willConfirmSave:false});
  await assert.rejects(bookWithOpeningRetry(page,request,page.options()),/保存结果未确认/);
  assert.equal(page.opens.length,1);
  assert.equal(page.saves.length,1);
});

test('a confirmed account permission or quota refusal is a failed save with the website reason', async()=>{
  for (const reason of ['您的账号没有预约权限', '当天已达到预约额度上限']) {
    const page = new CalendarPage({ saveAlerts:[reason] });
    const rejected = [];
    await assert.rejects(bookWithOpeningRetry(page, request, page.options({
      onSaveRejected:error=>rejected.push(error),
    })), error => error.saveRejected === true && error.websiteAlert === reason && error.code === 'WEBSITE_REJECTED');
    assert.equal(page.saves.length, 1);
    assert.equal(rejected.length, 1);
  }
});

test('a reservation server failure in the waiting frame ends the opening retry and reports the actual error', async()=>{
  const page = new CalendarPage({openAlerts:['提前7天才能预约'], waitingText:'连接预约服务器失败, 请稍后再试!'});
  const siteMessages = [];
  await assert.rejects(bookWithOpeningRetry(page, request, page.options({
    onStep: (step, message) => { if (step === 'website_alert') siteMessages.push(message); },
  })), error => error.code === 'BOOKING_SERVER_CONNECTION_FAILED' && error.openingRetryStopped);
  assert.deepEqual(page.opens.map(action => action.local-release), [0, 5000]);
  assert.equal(page.saves.length, 1);
  assert.match(siteMessages.at(-1), /连接预约服务器失败/);
});

test('a waiting frame without an explicit connection failure leaves a save unconfirmed', async()=>{
  const page = new CalendarPage({openAlerts:['提前7天才能预约'], waitingText:'正在等待预约服务器'});
  await assert.rejects(bookWithOpeningRetry(page, request, page.options()), error =>
    error.code === undefined && /保存结果未确认.*预约等待/.test(error.message));
  assert.equal(page.saves.length, 1);
});
