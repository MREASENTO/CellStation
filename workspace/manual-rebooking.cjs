'use strict';
const {randomUUID}=require('node:crypto');
const {reviewPlan}=require('./reviews.cjs');
const {recorder}=require('./timeline.cjs');
const {safeError,captureFailure}=require('./support-files.cjs');
const {bookWithOpeningRetry}=require('./reservation.cjs');
const pendingStates=new Set(['checking','saving']);
const eligibleStates=new Set(['failed','missed','needs_review']);
function checkedReview(job,attempt,now,outcome,message){
 const base=job.review||attempt.previousReview||{};
 return {...base,protocol:3,cycleId:base.cycleId||randomUUID(),state:outcome==='verified'?'verified':'failed',stage:'finished',nextAt:null,automatic:false,manualRequired:outcome!=='verified',notice:outcome==='verified'?undefined:'manual_required',checkedAt:now,message,
  history:[...(base.history||[]),{stage:'manual_rebook',automatic:false,startedAt:attempt.startedAt,checkedAt:now,durationMs:now-attempt.startedAt,outcome,message}].slice(-30)};
}
function uncertainReview(job,attempt,now){
 return {...job.review,protocol:3,cycleId:randomUUID(),state:'waiting',stage:'post_rebook',nextAt:now,automatic:false,manualRequired:false,notice:undefined,autoAttempts:1,
  rebooking:{attemptId:attempt.requestId,attemptCount:1,state:'uncertain',submittedAt:attempt.submittedAt,message:'手动重新预约保存结果待核对；本次保存机会已使用'},message:'手动重新预约结果待确认，先立即复核，不重复提交'};
}
function recoverManual(reviews){
 for(const job of Object.values(reviews.store.data.jobs)){
  const attempt=job.manualRebooking;if(!attempt||!pendingStates.has(attempt.state))continue;
  const uncertain=attempt.submittedAt!==undefined,now=reviews.clock();
  const keepReview=attempt.previousStatus==='needs_review'||attempt.verifyFirst,message=uncertain?'上次手动保存结果不明确，转入复核；不会自动重新提交':keepReview?'上次重新预约前核对已中断，原预约结果仍待核对；未再次提交':'上次手动重新预约已中断，可再次点击重新预约';
  reviews.store.job(job,{status:uncertain||keepReview?'needs_review':'failed',manualRebooking:{...attempt,state:uncertain?'uncertain':'interrupted',finishedAt:now,message},recovery:job.recovery?{...job.recovery,state:'stopped'}:undefined,...(uncertain?{review:uncertainReview(job,attempt,now)}:keepReview?{review:checkedReview(job,attempt,now,'error',message)}:{}),message});
 }
}
function result(job){
 const status=job.manualRebooking?.state==='not_open'?'not_open':job.status;
 return {verified:['success','already_exists'].includes(status),status,message:job.manualRebooking?.message||job.message};
}
function rebook(reviews,id,requestId,options={}){
 if(reviews.batchRebooking?.active&&(!options.batchId||reviews.store.data.rebookingBatch?.id!==options.batchId||reviews.store.data.rebookingBatch?.currentJobId!==id))return Promise.reject(new Error('批量重新预约正在处理，请等待完成或停止后再操作'));
 if(typeof id!=='string'||!Object.hasOwn(reviews.store.data.jobs,id)||typeof requestId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))return Promise.reject(new Error('重新预约请求无效'));
 const current=reviews.store.data.jobs[id];
 if(reviews.pending.has(id))return reviews.manualRequests.get(id)===requestId?reviews.pending.get(id):Promise.reject(new Error('该记录正在处理，请等待当前操作完成'));
 if([current.manualRebooking,...(current.manualRebookingHistory||[])].some(a=>a?.requestId===requestId))return Promise.resolve(result(current));
 const checkAssignment=()=>{
  const job=reviews.store.data.jobs[id];
  if(reviews.clock()<Date.parse(`${job.date}T${job.start}:00+08:00`)&&reviews.store.replacementAssignment(job)){
   throw new Error(reviews.store.data.config.enabled?'此时段已更换账号，调度将按新分配核对并处理。':'此时段已更换账号，启动调度后将按新分配处理。');
  }
 };
 reviews.manualRequests.set(id,requestId);
 return reviews.run(id,async()=>{
  checkAssignment();
  const target=reviews.target(id),job=target.job;
  if(!eligibleStates.has(job.status))throw new Error('仅失败、已错过或需核对的记录可重新预约');
  const plan=reviewPlan(job);
  const calculatedRelease=(plan.end-target.rules.release.advanceDays*86400)*1000;
  const releaseAt=Number.isFinite(job.releaseAt)?Math.max(job.releaseAt,calculatedRelease):calculatedRelease;
  const releaseText=new Date(releaseAt+8*3600000).toISOString().slice(0,16).replace('T',' ');
  const waiting={verified:false,status:'not_open',releaseAt,message:`预约将于北京时间 ${releaseText} 开放，届时可重新预约。`};
  if(reviews.clock()<releaseAt)return waiting;
  if(reviews.sessions.has(id)||reviews.otherAccountBusy(target.account.id,id))throw new Error('原账号有核对任务或网页正在使用，请关闭后重试');
  const needsPrecheck=job.status==='needs_review'||options.verifyFirst===true,version=reviews.controlVersion(),gate=(checkTime=true)=>{
   const live=reviews.store.data.jobs[id],account=reviews.store.data.accounts.find(a=>a.id===target.account.id),now=reviews.clock();
   if(reviews.closed||reviews.controlVersion()!==version||options.cancelled?.())throw new Error('手动重新预约已取消，未再次提交');
   if(!account||account.username!==target.account.username||account.revision!==target.account.revision)throw new Error('原账号配置已变化，请重新操作');
   if(checkTime&&now>=plan.start*1000)throw new Error('原使用时段已开始，无法重新预约');
   if(checkTime&&now<releaseAt)throw Object.assign(new Error(waiting.message),{code:'BOOKING_NOT_OPEN'});
   if(checkTime)checkAssignment();
   if(!reviews.canRun({...job,accountId:target.account.id}))throw new Error('原账号正在执行其他预约，请稍后重试');
   if(!eligibleStates.has(live?.status)||live.manualRebooking?.requestId!==requestId)throw new Error('预约状态已变化，请刷新记录');
  };
  if(!reviews.canRun({...job,accountId:target.account.id}))throw new Error('原账号正在执行其他预约，请稍后重试');
  const attempt={requestId,accountId:target.account.id,state:'checking',startedAt:reviews.clock(),previousStatus:job.status,previousMessage:job.message,previousReview:job.review,...(options.batchId?{batchId:options.batchId,verifyFirst:true}:{})};
  const history=[...(job.manualRebookingHistory||[]),...(job.manualRebooking?[job.manualRebooking]:[])].slice(-30);
  // Stop the old five-minute recovery before reserving the account for this explicit action.
  reviews.store.job(job,{manualRebooking:attempt,manualRebookingHistory:history,recovery:job.recovery?{...job.recovery,state:'stopped'}:undefined,...(needsPrecheck?{review:{...job.review,protocol:3,state:'checking',stage:'manual_rebook',nextAt:null,automatic:false,manualRequired:false,notice:undefined,message:'正在核对原预约结果；确认未预约后才重新提交'}}:{})});
  const onStep=recorder(reviews.store,job,reviews.clock),patch=changes=>{Object.assign(attempt,changes);reviews.store.job(job,{manualRebooking:{...attempt}});};let entry,sessionHealthy=false;
  onStep('manual_rebook_start','手动重新预约：使用原账号、原设备及原时段');
  try{
   gate(!needsPrecheck);entry=options.sessionPool?await options.sessionPool.acquire(target,onStep,options.cancelled):await reviews.session(target,false);gate(!needsPrecheck);
   if(needsPrecheck){
    onStep('manual_rebook_precheck','重新预约前自动核对原账号、原设备及原时段');
    const checked=await reviews.query(target,entry);gate(false);
    if(!checked||!Object.hasOwn(checked,'match')||(checked.match!==null&&(!checked.match||checked.match.id===undefined)))throw new Error('网站核对结果不完整，未重新提交');
    const checkedAt=reviews.clock(),message=checked.match?'核对确认网站已有本团队预约，未重复提交':'核对未发现本团队预约，继续检查实时空闲状态';
    patch({precheckedAt:checkedAt,precheckOutcome:checked.match?'verified':'not_found'});onStep('manual_rebook_prechecked',message);
    if(checked.match){
     patch({state:'already_exists',finishedAt:checkedAt,confirmedAt:checkedAt,reservationId:checked.match.id,message});
     reviews.store.job(job,{status:'already_exists',reservationId:checked.match.id,recheckedAt:checkedAt,confirmedAt:checkedAt,verifiedAt:new Date(checkedAt).toISOString(),message,review:checkedReview(reviews.store.data.jobs[id],attempt,checkedAt,'verified',message)});
     onStep('manual_rebook_confirmed',message);sessionHealthy=true;return result(reviews.store.data.jobs[id]);
    }
    reviews.store.job(job,{review:{...checkedReview(reviews.store.data.jobs[id],attempt,checkedAt,'not_found',message),state:'checking',stage:'manual_rebook',manualRequired:false,notice:undefined}});
   }
   gate();
   const identity=require('./site-identity.cjs'),request={date:job.date,start:job.start,end:job.end},bookingOptions={rules:target.rules,onStep,now:reviews.clock,releaseAt,beforeAction:()=>gate(),onCalendar:snapshot=>reviews.onCalendar?.(job,snapshot),onIdentity:userId=>{if(entry.userId&&String(userId)!==entry.userId)throw new Error('登录身份已变化，未保存');return identity.recordIdentity(reviews.store,target.account.id,userId,target.account);},profileIds:()=>identity.knownIdentities(reviews.store).map(a=>a.profileId),teamMembers:()=>reviews.store.data.config.teamMembers||[],identitiesComplete:()=>identity.knownIdentities(reviews.store).length===reviews.store.data.accounts.length};
   const first=await reviews.bookingApi.preflightBooking(entry.page,request,bookingOptions);gate();
   const booked=first.alreadyExists?{status:'already_exists',reservationId:first.reservationId}:await bookWithOpeningRetry(entry.page,request,{...bookingOptions,preflight:first,expectedUserId:first.userId,onSaveRejected:error=>patch({state:'checking',submittedAt:undefined,message:error.message}),beforeSave:()=>{
    gate();if(needsPrecheck&&attempt.precheckOutcome!=='not_found')throw new Error('尚未完成预约结果核对，未重新提交');if(attempt.submittedAt!==undefined)throw new Error('本次手动请求已提交，请先核对结果');
    patch({state:'saving',submittedAt:reviews.clock()});onStep('manual_rebook_submit','手动重新预约开始保存');
   }},reviews.bookingApi);
   if(!['created','already_exists'].includes(booked?.status))throw new Error('网站未返回可确认的预约结果');
   const confirmedAt=booked.confirmedAt||reviews.clock(),status=booked.status==='created'?'success':'already_exists',message=status==='success'?'手动重新预约成功，已从网站读回确认':'网站已有本团队预约，未重复提交';
   patch({state:status,finishedAt:reviews.clock(),confirmedAt,reservationId:booked.reservationId,message});
   onStep('manual_rebook_confirmed',message);
   reviews.store.job(job,{status,reservationId:booked.reservationId,confirmedAt,verifiedAt:new Date(confirmedAt).toISOString(),confirmationDelayMs:confirmedAt-job.releaseAt,submissionToConfirmationMs:attempt.submittedAt!==undefined?confirmedAt-attempt.submittedAt:undefined,message,review:job.review||needsPrecheck?{...reviews.store.data.jobs[id].review,state:'verified',stage:'finished',nextAt:null,manualRequired:false,notice:undefined,message}:undefined});
   sessionHealthy=true;
  }catch(error){
   if(['BOOKING_NOT_OPEN','WEBSITE_NOT_OPEN'].includes(error.code)&&attempt.submittedAt===undefined){
    const message=reviews.clock()<releaseAt?waiting.message:'网站开放边界尚未通过，未提交重新预约。';
    const manualRebooking={...attempt,state:'not_open',finishedAt:reviews.clock(),message};
    reviews.store.job(job,{status:job.status,review:job.review,recovery:job.recovery,manualRebooking});
    onStep('manual_rebook_finished',message);
    return {...waiting,message};
   }
   const message=safeError(error),diagnosticId=await captureFailure(reviews.root,job,'manual-rebook',error,entry?.page||reviews.sessions.get(id)?.page).catch(()=>undefined);
   patch({state:attempt.submittedAt!==undefined?'uncertain':'failed',finishedAt:reviews.clock(),message});onStep('manual_rebook_finished',message);
   if(attempt.submittedAt!==undefined){
    reviews.store.job(job,{status:'needs_review',diagnosticId,review:uncertainReview(reviews.store.data.jobs[id],attempt,reviews.clock()),message:'手动保存结果不明确，正在核对预约结果'});
    const startedAt=reviews.clock();let match=null,detail=message;
    try{({match}=await reviews.query(target,entry));}catch(queryError){detail=safeError(queryError);}
    const checked=reviews.finish(reviews.store.data.jobs[id],match,detail,false,'post_rebook',startedAt,match?'verified':'error');
    patch({state:checked.verified?'already_exists':'uncertain',...(checked.verified?{confirmedAt:reviews.clock(),reservationId:match.id}:{}),message:checked.message,finishedAt:reviews.clock()});
   }else {const detail=needsPrecheck?'重新预约未完成，原预约结果仍需核对：'+message:'手动重新预约未完成：'+message;reviews.store.job(job,{status:needsPrecheck?'needs_review':'failed',diagnosticId,message:detail,...(needsPrecheck?{review:checkedReview(reviews.store.data.jobs[id],attempt,reviews.clock(),attempt.precheckOutcome||'error',detail)}:{})});}
  }finally{const active=entry||reviews.sessions.get(id);reviews.sessions.delete(id);if(options.sessionPool)await options.sessionPool.release(target,active,sessionHealthy);else await active?.browser.close().catch(()=>{});}
  return result(reviews.store.data.jobs[id]);
 }).finally(()=>reviews.manualRequests.delete(id));
}
module.exports={rebook,recoverManual};
