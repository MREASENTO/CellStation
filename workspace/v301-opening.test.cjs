'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const testRoot = path.resolve(__dirname, '../work/tests');
fs.mkdirSync(testRoot, {recursive:true});
process.env.CELLSTATION_DATA_ROOT = fs.mkdtempSync(path.join(testRoot, 'opening-'));
const { preflightBooking, prepareBooking, commitBooking, selectSlot } = require('./reservation.cjs');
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
  constructor({local=release, server=release, headers=true, age, rejectOpening=false} = {}) {
    super();
    Object.assign(this,{local,server,headers,age,rejectOpening,opens:[],saves:[],reads:0,opened:false});
    this.request = {get:async url=>{
      this.reads++;
      const initial = new URL(url).searchParams.get('start')==='0';
      const components = this.saves.length && initial ?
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
        if (this.rejectOpening) {
          this.emit('dialog',{message:()=> '此仪器创建预约的最早提前时间是 7天',dismiss:async()=>{}});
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
          this.emit('request',{method:()=> 'POST',response:async()=>({finished:async()=>{},status:()=>200})});
        }} : {waitFor:()=>this.opened ? Promise.resolve() : new Promise(()=>{}),fill:async()=>{}},
      };
      return form;
    }
    return {};
  }
}

test('read-only prewarm waits for both clocks before opening a form and saving once', async()=>{
  const page = new CalendarPage({local:release-90000,server:release-93000});
  const preview = await preflightBooking(page,request,page.options({allowBeforeRelease:true}));
  assert.equal(page.opens.length,0);
  page.local=release+721;
  page.server=release-2279;
  const steps=[];
  const prepared = await prepareBooking(page,request,page.options({
    preflight:preview,onStep:step=>steps.push(step),
  }));
  assert.ok(steps.includes('server_release_wait'));
  assert.equal(page.opens.length,1);
  assert.ok(page.opens[0].local>=release+5000 && page.opens[0].server>=release+5000);
  assert.equal(page.saves.length,0);
  const booked = await commitBooking(page,request,page.options({expectedUserId:prepared.userId}));
  assert.equal(booked.status,'created');
  assert.equal(page.saves.length,1);
  assert.ok(page.saves[0].local>=release+5000 && page.saves[0].server>=release+5000);
});

test('even an explicit prewarm flag cannot open a form or save a future slot', async()=>{
  const page = new CalendarPage({local:release-1,server:release+10000});
  const options = page.options({allowBeforeRelease:true});
  await assert.rejects(prepareBooking(page,request,options),/尚未开放/);
  await assert.rejects(selectSlot(page,request.date,request.start,options),/尚未开放/);
  await assert.rejects(commitBooking(page,request,options),/尚未开放/);
  assert.deepEqual([page.reads,page.opens.length,page.saves.length],[0,0,0]);
});

test('missing or cached server time never authorizes the opening click', async()=>{
  for (const response of [{headers:false},{age:'30'}]) {
    const page=new CalendarPage({local:release+10000,server:release+10000,...response});
    await assert.rejects(prepareBooking(page,request,page.options()),error=>error.code==='BOOKING_CLOCK_UNCONFIRMED');
    assert.equal(page.opens.length,0);
    assert.equal(page.saves.length,0);
    assert.ok(page.reads<=21);
  }
});

test('save still requires fresh server confirmation and a valid clock after the state hook', async()=>{
  const page = new CalendarPage({local:release+7000,server:release+7000});
  await prepareBooking(page,request,page.options());
  page.server=release+4000;
  let saving=0;
  await assert.rejects(commitBooking(page,request,page.options({beforeSave:()=>{saving++;}})),
    error=>error.code==='BOOKING_CLOCK_UNCONFIRMED');
  assert.equal(saving,0);
  page.server=release+7000;
  await assert.rejects(commitBooking(page,request,page.options({beforeSave:()=>{page.local=release+4999;}})),
    error=>error.code==='BOOKING_NOT_OPEN');
  assert.equal(page.saves.length,0);
});

test('opening obeys a later recorded release and a cancellation during read-only waiting', async()=>{
  const savedRelease = release+10000;
  const page = new CalendarPage({local:release+7000,server:release+7000});
  await prepareBooking(page,request,page.options({releaseAt:savedRelease}));
  assert.ok(page.opens[0].local>=savedRelease+5000 && page.opens[0].server>=savedRelease+5000);
  const waiting = new CalendarPage();
  await assert.rejects(prepareBooking(waiting,request,waiting.options({
    beforeAction:()=>{ if(waiting.local>release)throw new Error('模拟暂停'); },
  })),/模拟暂停/);
  assert.equal(waiting.opens.length,0);
});

test('a website opening rejection stops the scheduled worker without probing it again', async()=>{
  const page = new CalendarPage({local:release+8000,server:release+8000,rejectOpening:true});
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
  await assert.rejects(BrowserWorker.prototype.commit.call(worker,job,()=>assert.fail('unexpected save')),
    error=>error.code==='WEBSITE_NOT_OPEN');
  assert.equal(page.opens.length,1);
  assert.equal(page.saves.length,0);
});
