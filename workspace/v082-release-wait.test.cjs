'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{BrowserWorker}=require('./browser-worker.cjs');
function fixture(limit,used=0){const record={retryCount:used},store={data:{config:{enabled:true,graceSeconds:60,retryPolicy:{taskRetries:limit}},jobs:{test:record}},job:(_job,patch)=>Object.assign(record,patch)},worker=new BrowserWorker(store,__dirname);worker.sessions.set('a',{page:{isClosed:()=>false,waitForTimeout:async()=>{}},preflight:{userId:'9'}});worker.releaseSession=async()=>{};const job={id:'test',accountId:'a',equipment:{equipmentId:37,equipmentName:'test'},date:'2026-10-29',start:'08:30',end:'09:00',releaseAt:Date.now()-1000};return{worker,job,record};}
test('confirmed opening uses one preparation and one save without consuming the retry budget', async()=>{
  const f=fixture(2,1);
  let opens=0,saves=0;
  f.worker.bookingApi={
    prepareBooking:async(_page,_request,options)=>{
      assert.equal(options.releaseAt,f.job.releaseAt);
      opens++;
      return {alreadyExists:false};
    },
    commitBooking:async(_page,_request,options)=>{
      await options.beforeSave();
      saves++;
      return {status:'created'};
    },
  };
  try {
    const result=await f.worker.commit(f.job,()=>{});
    assert.equal(result.status,'created');
    assert.deepEqual([opens,saves,f.record.retryCount],[1,1,1]);
  } finally { await f.worker.close(); }
});
test('opening denials use their own five-second interval and preserve the normal retry budget', async()=>{
  for(const [limit,used] of [[0,0],[2,1],[20,0]]){
    const f=fixture(limit,used);
    let opens=0;
    const waits=[];
    f.worker.sessions.get('a').page.waitForTimeout=async ms=>waits.push(ms);
    const rejection=Object.assign(new Error('网站提示：此仪器创建预约的最早提前时间是 7天'),{code:'WEBSITE_NOT_OPEN',retryable:false});
    const occupied=Object.assign(new Error('网站提示：占用'),{code:'WEBSITE_REJECTED'});
    f.worker.bookingApi={
      prepareBooking:async()=>{opens++;throw opens<3?rejection:occupied;},
      commitBooking:async()=>assert.fail('unexpected save'),
      preflightBooking:async()=>assert.fail('unexpected recheck after a release refusal'),
    };
    try {
      await assert.rejects(f.worker.commit(f.job,()=>{}), error=>error===occupied);
      assert.equal(opens,3);
      assert.deepEqual(waits,[5000,5000]);
      assert.equal(f.record.retryCount,used);
    } finally { await f.worker.close(); }
  }
});
test('an existing own booking discovered after an opening rejection is not saved again',async()=>{const f=fixture(2);f.worker.bookingApi={prepareBooking:async()=>{const e=new Error('网站提示：占用');e.code='WEBSITE_REJECTED';throw e;},preflightBooking:async()=>({alreadyExists:true,reservationId:'existing'}),commitBooking:async()=>{throw new Error('must not save');}};const result=await f.worker.commit(f.job,()=>{});assert.equal(result.status,'already_exists');assert.equal(f.record.retryCount,0);});
