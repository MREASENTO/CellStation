'use strict';
const $ = s => document.querySelector(s);
const make = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const day = ms => new Date(ms + 28800000).toISOString().slice(0, 10);
const fmt = (ms, full = false) => Number.isFinite(Number(ms)) ? new Date(Number(ms) + 28800000).toISOString().slice(full ? 0 : 11, 23).replace('T', ' ') : '—';
const identity = a => a.accountOwner || a.owner || a.username || a.accountLabel || '未分配账号';
const labels = { queued:'等待准备', preparing:'登录准备中', ready:'等待开放', prewarm_wait:'预热未完成', saving:'正在保存', success:'预约成功', already_exists:'已存在', failed:'预约失败', needs_review:'预约结果待核对', missed:'已错过', retrying:'等待重试', skipped:'已跳过', disabled:'未分配', planned:'计划中' };
const reviewBusy = new Set();
let batchStartPending=false;
let watchedBatchId = null;
const batchActive=()=>['running','cancelling'].includes(state?.rebookingBatch?.state);
const batchLabels = {running:'处理中', cancelling:'正在停止', completed:'已完成', cancelled:'已停止', interrupted:'已中断'};
const needsAction = j => ['needs_review','failed','missed'].includes(j.status);
const shortMessage = text => String(text || '').replace(/\x1b\[[0-9;]*m/g, '').split('\n')[0];
function jobLabel(job) {
  if (['checking','saving'].includes(job.manualRebooking?.state)) return '手动重新预约中';
  if (job.status === 'needs_review') {
    const review = job.review;
    if (review?.manualRequired) return '预约结果无法确认';
    if (review?.state === 'rebooking' || review?.stage === 'rebook') return '首次复核后补约中';
    if (review?.accountAssignmentRevision && review.state === 'checking') return '正在用新账号复核';
    if (review?.state === 'checking') {
      return ({ immediate:'首次复核中', post_rebook:'补约后即时复核中', delayed:review.protocol===3?'最终复核中':'再次复核中' })[review.stage] || '正在核对';
    }
    if (review?.state === 'waiting' && review.stage === 'delayed') return review.protocol===3?'等待最终复核':'等待再次复核';
    return '预约结果待核对';
  }
  if (job.recovery?.origin === 'account-change' && ['waiting','running'].includes(job.recovery.state)) {
    if (job.status === 'saving') return '正在用新账号保存';
    if (job.recovery.state === 'running') return '正在用新账号预约';
    if (!job.recovery.attempts) return '等待用新账号预约';
  }
  if (job.recovery?.state === 'waiting') return '本次预约失败，等待重试';
  if (job.recovery?.state === 'running' && job.status !== 'saving') return '恢复预约中';
  return labels[job.status] || job.status;
}
const jobTone = j => ['checking','saving'].includes(j.manualRebooking?.state)||j.status==='needs_review'||['waiting','running'].includes(j.recovery?.state)?'review':['success','already_exists'].includes(j.status)?'good':['failed','missed'].includes(j.status)?'bad':'muted';
function reviewActions(job) {
  const root=make('span','review-actions');root.dataset.jobId=job.id;
  if(!needsAction(job))return root;
  for(const [mode,text]of [['rebook','重新预约'],['recheck','重新核对'],['open','打开网页核对']]){
    const action=button(text,async()=>{
      if(reviewBusy.has(job.id))return;reviewBusy.add(job.id);action.textContent=mode==='rebook'?'正在重新预约…':mode==='recheck'?'正在核对…':'正在登录…';
      try{if(mode==='rebook')await window.cellStationFlush();const result=await api('reviews/'+mode,{jobId:job.id,...(mode==='rebook'?{requestId:crypto.randomUUID()}:{})});toast(result.message,false,result.verified||result.ready||result.status==='not_open'?'':'review');}
      finally{reviewBusy.delete(job.id);action.textContent=text;await refresh();}
    });
    const ended=Date.parse(`${job.date}T${job.start}:00+08:00`)<=(state?.serverTime||Date.now());
    action.disabled=batchActive()||reviewBusy.has(job.id)||['checking','rebooking'].includes(job.review?.state)||['checking','saving'].includes(job.manualRebooking?.state)||(mode==='rebook'&&ended&&job.status!=='needs_review');
    if(mode==='rebook'){action.dataset.action='rebook';action.title=ended?(job.status==='needs_review'?'仅核对原预约结果；使用时段已开始，不再提交':'原使用时段已开始，无法重新预约'):'使用原账号和设备核对原时段，确认未预约且空闲后重新提交';}root.append(action);
  }
  return root;
}
const steps = { scheduled_session_new:"定时账号登录",scheduled_session_reused:"定时复用登录",scheduled_session_refresh:"定时登录状态恢复",scheduled_live_checked:"开放后实时核对", batch_session_new:"批量账号登录",batch_session_reused:"复用登录并确认身份",batch_session_refresh:"会话失效重新登录", manual_rebook_precheck:"重新预约前核对开始",manual_rebook_prechecked:"重新预约前核对完成", manual_rebook_start:"手动重新预约开始",manual_rebook_submit:"手动重新预约保存",manual_rebook_confirmed:"手动重新预约确认",manual_rebook_finished:"手动重新预约处理结束", review_rebook_start:'首次复核后开始补约',review_rebook_empty:'补约前两次空闲核验',review_rebook_submit:'额外补约保存一次',review_rebook_finished:'补约处理结束', server_release_wait:'等待服务器开放', slot_warmed:'时间已提前预选',final_availability_checked:'保存前新日历核对',save_response:'保存响应返回',receipt_warning:'回执生成提示', website_alert:'网站拒绝原因', open_form:'打开表单', form_opened:'表单已打开', prepare_start:'任务开始', browser_open:'后台浏览器就绪', login_page:'登录页加载', captcha_capture:'验证码截图', ocr_start:'OCR开始', ocr_complete:'OCR完成', captcha_refresh:'验证码刷新', login_submit:'提交登录', login_confirmed:'登录成功', equipment_open:'仪器日历加载', availability_checked:'目标周及冲突核对', ready:'准备就绪', prewarm_incomplete:'预热未完成', release_reached:'核对网站开放时间', form_verified:'表单填写与核对', save_click:'调用保存按钮', save_request:'预约保存请求已发送', save_click_returned:'保存点击返回', record_verified:'网站记录核实成功', result_confirmed:'结果确认完成' };
let state, restoreToken, view = 'overview', controlPending = false, offset = 0;
let historyJobId = null;
let stateRequest = 0, appliedStateRequest = 0;
let dailyRequest = 0, dailyKey, dailyDate;
const dateFollow = new DateFollow(), siteDateFollow=new DateFollow(0), dateIds = ['plan-date','exclusion-date','assignment-date','site-date'];
const dateModel=id=>id==='site-date'?siteDateFollow:dateFollow;
const dateButtons = new Map();
function syncDates(now = Date.now() + offset) {
  const changed = [];
  for (const id of dateIds) {
    const input = $('#'+id), model=dateModel(id), value = model.next(id,input.value,now,document.activeElement===input);
    if (value !== input.value) { input.value = value; changed.push(id); }
    const follow = model.follows(id), action = dateButtons.get(id), target=id==='site-date'?'今天':'今天＋7天';
    action.textContent = follow ? '跟随'+target : '恢复跟随'+target;
    action.setAttribute('aria-pressed',String(follow));
    action.title = follow ? '按北京时间自动更新日期；可选择其他日期' : '当前为手动日期；点击恢复自动更新';
  }
  if (!state) return;
  if (changed.includes('plan-date')) loadDaily();
  if (view==='accounts' && changed.includes('assignment-date')) loadAssignment().catch(e=>toast(e.message,true));
  if (changed.includes('site-date')&&view==='site'){renderSite();startSiteRead();}
}
for (const id of dateIds) {
  const input = $('#'+id), action = button('跟随日期',()=>{dateModel(id).resume(id);syncDates();},'date-follow-button');
  action.setAttribute('aria-label',(input.getAttribute('aria-label')||input.closest('label')?.childNodes[0]?.textContent.trim()||'目标预约日期')+'：恢复自动跟随');
  input.insertAdjacentElement('afterend',action);dateButtons.set(id,action);
  input.addEventListener('change',()=>{dateModel(id).edit(id,input.value,Date.now()+offset);syncDates();if(id==='site-date'&&view==='site')renderSite();});
  input.addEventListener('blur',()=>syncDates());
}
const dirty = new Set(), timers = new Map(), revisions = new Map();
let queue = Promise.resolve(), toastTimer, saveErrors = new Map();
function toast(text, error = false, tone = '') { $('#toast').textContent = text; $('#toast').className = error ? 'error' : tone; $('#toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('#toast').hidden = true; }, error ? 9000 : 3500); }
async function api(route, body, method = 'POST') {
  const response = await fetch('/api/' + route, { method, headers:{'Content-Type':'application/json','X-CSRF-Token':state?.csrfToken || ''}, ...(body === undefined ? {} : { body:JSON.stringify(body) }) });
  const result = await response.json(); if (!response.ok) throw new Error(result.error || '操作未完成'); return result;
}
function savedState() { const e = $('#autosave-state'); const errors = [...saveErrors.values()]; e.textContent = errors.length ? '保存失败 · ' + errors[0] : dirty.size ? '正在保存…' : '所有更改已保存'; e.className = errors.length ? 'save-error' : dirty.size ? 'saving' : 'saved'; }
function autosave(key, action, delay = 450) {
  const revision = (revisions.get(key) || 0) + 1; revisions.set(key, revision);
  dirty.add(key); saveErrors.delete(key); savedState();
  if (timers.has(key)) clearTimeout(timers.get(key).timer);
  const run = () => {
    timers.delete(key);
    queue = queue.then(async () => { try { await action(); if (revisions.get(key) === revision) { dirty.delete(key); saveErrors.delete(key); } } catch (e) { if (revisions.get(key) === revision) saveErrors.set(key,e.message); toast('未保存：' + e.message,true); } finally { savedState(); await refresh(); } });
  };
  timers.set(key,{ timer:setTimeout(run,delay),run });
}
window.cellStationFlush = async () => { for (const item of [...timers.values()]) { clearTimeout(item.timer); item.run(); } await queue; if (saveErrors.size) throw new Error('有修改未保存，请检查红色保存提示'); };
function theme() { const selected = $('#setting-theme').value || state?.config.theme || 'system'; document.documentElement.dataset.theme = selected; }
async function refresh() {
  const request = ++stateRequest;
  const query = historyJobId ? '?historyJobId=' + encodeURIComponent(historyJobId) : '';
  try {
    const response = await fetch('/api/state' + query);
    if (!response.ok) throw new Error();
    const snapshot = await response.json();
    if (request < appliedStateRequest) return;
    appliedStateRequest = request;
    state = snapshot;
    offset = state.serverTime - Date.now();
    $('#connection-warning').hidden = true;
    syncDates(state.serverTime);
    render();
  } catch { if (request >= appliedStateRequest) $('#connection-warning').hidden = false; }
}
function button(text, action, cls = 'table-action') { const e = make('button',cls,text); e.type='button'; e.addEventListener('click',async()=>{ e.disabled=true; try { await action(); } catch(err) { toast(err.message,true); } finally { e.disabled=false; } }); return e; }
function render() {
  const enabled = state.accounts.filter(a=>a.enabled);
  $('#nav-account-count').textContent=state.accounts.length;
  $('#enabled-account-count').textContent=`${enabled.length} / 5 已启用`;
  $('#stat-accounts').textContent=enabled.length;
  $('#stat-success').textContent=state.jobs.filter(j=>day(j.releaseAt)===day(state.serverTime)&&['success','already_exists'].includes(j.status)).length;
  $('#equipment-name').textContent=state.config.equipments?.filter(e=>e.enabled).map(e=>e.equipmentName).join(' → ')||state.config.equipment.equipmentName;
  $('#equipment-detail').textContent=`启用 ${state.config.equipments?.filter(e=>e.enabled).length||0} 个设备 · 按列表顺序依次预约 · 备注：cell`;
  $('#equipment-current').textContent='当前：'+state.config.equipment.equipmentName;
  const active = state.jobs.find(j=>j.status==='saving') || state.jobs.find(j=>j.status==='preparing') || state.jobs.find(j=>j.status==='ready') || state.jobs.find(j=>j.status==='retrying') || state.jobs.find(j=>j.status==='prewarm_wait');
  const activeCaption = active?.status==='prewarm_wait' ? '预热未完成 · 等待开放' : active && jobLabel(active);
  const selected = state.plan.filter(j=>j.selected&&j.equipmentEnabled!==false);
  const nextDate = plusDays(day(state.serverTime),7);
  const unassigned = selected.some(j=>j.date===nextDate&&!j.skipped&&!j.available);
  let caption = state.pendingStart || controlPending ? '启动检测中' : state.config.enabled ? activeCaption || (state.jobs.some(j=>j.review?.state==='checking')?'运行中 · 正在核对':state.jobs.some(j=>j.recovery?.state==='waiting')?'运行中 · 等待网站恢复':state.jobs.some(j=>j.status==='needs_review'&&j.review?.state==='waiting')?'运行中 · 等待自动核对':!selected.length ? '运行中 · 未选择预约窗口' : unassigned ? '运行中 · 有时段待分配' : '运行中 · 等待下次开放') : '已暂停 · 不执行预约';
  $('#persistent-run-status').textContent=caption;$('#persistent-run-status').dataset.active=String(state.config.enabled);
  const chip=$('#running-state'); chip.textContent=caption; chip.className='state-chip '+((state.pendingStart||controlPending)?'checking':state.config.enabled?(active?.status==='saving'?'saving':'running'):'paused');
  const control=$('#control-button'); control.textContent=(state.pendingStart||controlPending)?'取消启动':state.config.enabled?'暂停调度':'启动调度'; control.disabled=false;
  const network=state.operations?.network;
  const notices=[];
  if(network==='offline')notices.push('网络已断开，可能影响预约。请检查连接。');
  if(state.config.enabled&&!selected.length)notices.push('请在“账号管理 → 时段与分配”中选择预约窗口。');
  if(unassigned)notices.push(`${nextDate} 有时段尚未分配可用账号，可在“时段与分配”中手动指定。`);
  $('#runtime-warning').hidden=!notices.length;$('#runtime-warning').textContent=notices.join(' ');
  window.cellStationRenderV100?.(state); renderSettings(); renderPersonal(); renderSite(); renderAccounts(); renderTeam(); renderWindows(); renderAssignment(); if(view==='accounts')loadAssignment().catch(e=>toast(e.message,true));
  renderBatchRebooking();
  renderBookingResult();
  if (view==='history') { renderBatchResults(); renderHistory(); renderActivity(); }
  loadDaily();
  renderHealth(); renderExclusions(); updateClock();
  $('#desktop-settings-hint').hidden=state.desktop;
  $('.local-badge').textContent=state.desktop?'桌面版':'本机服务';
}
function renderBookingResult() {
  const today = day(state.serverTime);
  const latest = state.jobs.reduce((recent, job) => {
    const finished = (job.status === 'failed' && !['running','waiting'].includes(job.recovery?.state)) ||
      job.status === 'missed' || (job.status === 'needs_review' && job.review?.manualRequired);
    return finished && job.date >= today && (!recent || job.updatedAt > recent.updatedAt) ? job : recent;
  }, null);
  const box = $('#booking-result');
  box.hidden = !latest;
  if (!latest) return;
  box.classList.toggle('review', latest.status === 'needs_review');
  const detail = latest.status === 'needs_review' ? latest.review?.message || latest.message : latest.message;
  const text = [jobLabel(latest), `${latest.date} ${latest.start}–${latest.end}`, latest.equipment?.equipmentName, identity(latest), shortMessage(detail)].filter(Boolean).join(' · ');
  const message = $('#booking-result-message');
  if (message.textContent !== text) message.textContent = text;
  $('#booking-result-record').dataset.jobId = latest.id;
}
function renderSettings() {
  const d=state.desktopSettings;
  if(!dirty.has('auto-activation')){$('#setting-plan-auto').checked=state.config.autoActivateByPlan===true;$('#setting-auto-pause').value=state.config.autoActivationPauseSeconds??1800;}
  renderAutomaticState();
  const importingBlocked=Boolean(state.config.enabled||state.pendingStart||controlPending||state.operations?.health?.running);
  $('#restore-file').disabled=importingBlocked; $('#restore-file').parentElement.classList.toggle('disabled', importingBlocked);
  $('#backup-import-hint').textContent=importingBlocked?'当前正在运行或检测，请先暂停并等待任务结束后导入。':'按登录账号合并；本机其他账号、执行记录和截图保留。';
  for (const [id,key] of [['setting-autostart','autoStart'],['setting-start-booking','startBookingOnLaunch'],['setting-resume','resumeSchedule'],['setting-notifications','failureNotifications']]) {
    $('#'+id).disabled=!d; if(!dirty.has('desktop-'+key)) $('#'+id).checked=(key==='autoStart'?(d?.autoStartEnabled??d?.autoStart):d?.[key]) || false;
  }
  if(!dirty.has('theme')) $('#setting-theme').value=state.config.theme || 'system'; theme();
  if(!dirty.has('retention')){const policy=state.config.retentionPolicy;$('#setting-retention-enabled').checked=policy.enabled;$('#setting-compress-days').value=policy.compressAfterDays;$('#setting-delete-days').value=policy.deleteAfterDays;}
  const maintenance=state.operations?.retention;$('#retention-status').textContent=maintenance?maintenance.error?'上次维护未完成：'+maintenance.error:`上次维护 ${fmt(maintenance.at,true)} · 压缩 ${maintenance.compressed||0} 项 · 清理 ${maintenance.deleted||0} 项；后台维护避开临近预约时段。`:'默认7天压缩、30天清理；后台低优先级维护，避开临近预约时段。';
  if(!dirty.has('catch-up'))$('#setting-catch-up').checked=state.config.catchUpEnabled!==false;
  if(!dirty.has('review-policy'))$('#setting-review-interval').value=state.config.reviewPolicy.retryIntervalSeconds??state.config.reviewPolicy.retryIntervalMinutes*60;
  if(!dirty.has('review-rebook'))$('#setting-review-rebook').checked=state.config.reviewRebookEnabled!==false;
  if(!dirty.has('retry')) { $('#setting-task-retries').value=state.config.retryPolicy.taskRetries; $('#setting-captcha-retries').value=state.config.retryPolicy.captchaRetries; }
  $('#startup-status').textContent=d?.startupMessage || (d?.autoStart?'已启用 · 当前Windows用户':'已关闭');
  $('#startup-status').title=d?.startupExecutable||'';
  $('#repair-startup').disabled=!d;
  $('#retry-policy-note').textContent='修改后自动保存；当前任务沿用开始时的次数，后续任务使用新设置。0表示关闭短间隔重试；网站恢复重试另按5分钟执行。';
  $('#retry-explanation').textContent=`保存前短暂错误额外重试${state.config.retryPolicy.taskRetries}次；验证码点击刷新后额外重试${state.config.retryPolicy.captchaRetries}次。保存结果不明确时立即复核；${state.config.reviewRebookEnabled!==false?'未确认先核对空闲并额外补约一次，再即时复核；仍未确认':'未确认'}则等待${state.config.reviewPolicy.retryIntervalSeconds??state.config.reviewPolicy.retryIntervalMinutes*60}秒后最终复核。最终未确认会明确提醒你自主复核。`;
}
function renderAutomaticState(now=Date.now()+offset){
  if(batchActive()){const b=state.rebookingBatch,caption=`批量重新预约 · ${b.date} · ${b.processed}/${b.total}${b.state==='cancelling'?' · 正在停止':''}`;$('#persistent-run-status').textContent=caption;$('#running-state').textContent=caption;$('#running-state').className='state-chip checking';$('#control-button').textContent='停止批量';$('#control-button').disabled=b.state==='cancelling';return;}
  const manual=state?.jobs.find(j=>['checking','saving'].includes(j.manualRebooking?.state));
  if(manual){const caption=manual.manualRebooking.state==='saving'?'正在重新预约 · 保存中':'正在重新预约 · 单次手动任务';$('#persistent-run-status').textContent=caption;$('#running-state').textContent=caption;$('#running-state').className='state-chip checking';$('#control-button').textContent='取消重新预约';return;}
  if(!state)return;const a=state.autoActivation,root=$('#automatic-start-status');if(!a){root.textContent='自动开始状态暂不可用';return;}
  const left=a.nextAt?Math.max(0,Math.ceil((a.nextAt-now)/1000)):0,count=String(Math.floor(left/3600)).padStart(2,'0')+':'+String(Math.floor(left%3600/60)).padStart(2,'0')+':'+String(left%60).padStart(2,'0');
  root.textContent=a.message+(a.nextAt?' · '+(a.kind==='resume'?'自动恢复于 ':'计划自动开始于 ')+fmt(a.nextAt,true)+(left?' · 剩余 '+count:''):'');
  if(!state.config.enabled&&!state.pendingStart&&!controlPending&&state.config.autoActivateByPlan){
    const caption=a.status==='error'?'自动开始待处理':a.kind==='resume'?(left?'暂停倒计时 '+count:'等待自动恢复'):a.nextAt?'定时待机 · '+fmt(a.nextAt).slice(0,8)+' 自动开始':'定时待机 · 等待预约计划';
    $('#persistent-run-status').textContent=caption;$('#running-state').textContent=caption;$('#running-state').className='state-chip armed';$('#control-button').textContent='立即开始预约';
  }
}
function saveAutoActivation(){
  const input=$('#setting-auto-pause');if(!input.value||!input.checkValidity()||!Number.isSafeInteger(Number(input.value))){const pending=timers.get('auto-activation');if(pending)clearTimeout(pending.timer);timers.delete('auto-activation');revisions.set('auto-activation',(revisions.get('auto-activation')||0)+1);dirty.add('auto-activation');saveErrors.set('auto-activation','暂停等待时间需为正整数秒');savedState();return;}
  const policy={enabled:$('#setting-plan-auto').checked,pauseSeconds:Number(input.value)};autosave('auto-activation',()=>api('auto-activation',policy,'PUT'),150);
}
$('#setting-plan-auto').addEventListener('change',saveAutoActivation);$('#setting-auto-pause').addEventListener('input',saveAutoActivation);
let personalAccountSignature,personalEquipmentSignature;
function renderPersonal(){
  const account=$('#personal-account'),equipment=$('#personal-equipment');
  const accounts=state.accounts,items=state.config.equipments||[];
  const accountKey=JSON.stringify([accounts,state.config.personalAccountId]);
  if(accountKey!==personalAccountSignature&&!dirty.has('personal-account')){
    personalAccountSignature=accountKey;account.replaceChildren();const placeholder=make('option','','请选择本人账号');placeholder.value='';account.append(placeholder);
    for(const a of accounts){const option=make('option','',(a.owner||'未备注使用人')+' / '+a.username+(a.enabled?'':'（已停用）'));option.value=a.id;account.append(option);}
    account.value=state.config.personalAccountId||'';
  }
  const equipmentKey=JSON.stringify(items);
  if(equipmentKey!==personalEquipmentSignature){const previous=equipment.value;personalEquipmentSignature=equipmentKey;equipment.replaceChildren();for(const e of items){const option=make('option','',e.equipmentName+(e.enabled?'':'（已停用）'));option.value=String(e.equipmentId);equipment.append(option);}equipment.value=items.some(e=>String(e.equipmentId)===previous)?previous:String(items.find(e=>e.enabled)?.equipmentId||items[0]?.equipmentId||'');}
  $('#open-personal-site').disabled=!account.value||!equipment.value;
}
$('#personal-account').addEventListener('change',()=>{const id=$('#personal-account').value||null;$('#open-personal-site').disabled=!id||!$('#personal-equipment').value;autosave('personal-account',()=>api('personal-account',{accountId:id},'PUT'),0);});
$('#personal-equipment').addEventListener('change',()=>{$('#open-personal-site').disabled=!$('#personal-account').value||!$('#personal-equipment').value;});
$('#open-personal-site').addEventListener('click',async()=>{const button=$('#open-personal-site');button.disabled=true;try{await window.cellStationFlush();const result=await api('website/open-personal',{equipmentId:Number($('#personal-equipment').value)});toast(result.message,false,result.ready?'':'review');}catch(e){toast(e.message,true);}finally{button.disabled=false;}});
let siteRequest=0,siteError=null,siteStarting=false,siteKey='',siteEquipmentKey='',siteDetail=null,siteAllDay=false,siteHourStart=0,siteScrollKey='',siteClockSecond=null,siteClockHour=null;
const plusDays=(date,n)=>day(Date.parse(date+'T00:00:00+08:00')+n*86400000);
const weekOf=date=>{const ms=Date.parse(date+'T00:00:00+08:00');return plusDays(date,-new Date(ms+28800000).getUTCDay());};
function changeSiteWeek(n){const input=$('#site-date');input.value=plusDays(input.value,n*7);siteDateFollow.edit('site-date',input.value,Date.now()+offset);syncDates();renderSite();}
$('#site-prev').addEventListener('click',()=>changeSiteWeek(-1));$('#site-next').addEventListener('click',()=>changeSiteWeek(1));
$('#site-equipment').addEventListener('change',()=>{siteKey='';renderSite();});
$('#site-all-day').addEventListener('change',()=>{siteAllDay=$('#site-all-day').checked;siteKey='';siteScrollKey='';renderSite();});
$('#site-now').addEventListener('click',()=>{const now=Date.now()+offset,today=day(now);if(weekOf($('#site-date').value)!==weekOf(today)){siteDateFollow.resume('site-date');syncDates(now);renderSite();}updateSiteClock(now,true);const line=$('.site-now-line');if(line){const scroll=$('#site-calendar-scroll'),column=line.parentElement;scroll.scrollTop=Math.max(0,parseFloat(line.style.top)-100);scroll.scrollLeft=Math.max(0,column.offsetLeft-$('#site-calendar').offsetLeft-70);}});
async function startSiteRead(force=false){
  if(!state||!$('#site-date').value)return;const request=++siteRequest;siteError=null;siteStarting=true;renderSite();
  try{await api('website/read',{date:$('#site-date').value,force});if(request===siteRequest)await refresh();}
  catch(e){if(request===siteRequest){siteError=e.message;toast(e.message,true);}}
  finally{if(request===siteRequest){siteStarting=false;renderSite();}}
}
function renderSite(){
  const date=$('#site-date').value;if(!date)return;const start=weekOf(date),end=plusDays(start,6),now=Date.now()+offset,today=day(now);$('#site-week-label').textContent=start.replaceAll('-','/')+' - '+end.replaceAll('-','/');
  const select=$('#site-equipment'),devices=(state.config.equipments||[]).filter(d=>d.enabled!==false),deviceKey=JSON.stringify(devices);
  if(deviceKey!==siteEquipmentKey){siteEquipmentKey=deviceKey;const selected=select.value;select.replaceChildren();for(const d of devices){const o=make('option','',d.equipmentName);o.value=String(d.equipmentId);select.append(o);}if(devices.some(d=>String(d.equipmentId)===selected))select.value=selected;}
  const result=state.siteAppointments||{status:'idle',rows:[]},loading=result.status==='loading',range=result.deviceRanges?.[select.value],checked=range?.checkedAt||result.checkedAt;
  $('#refresh-site').disabled=loading||siteStarting;
  $('#site-summary').textContent=(siteError||result.message||'保留过去30天和未来7天预约；确认后即时同步。')+(checked?' · 缓存更新于 '+fmt(checked,true).slice(0,19):'')+(range?' · 读取范围 '+range.start+' 至 '+range.end:result.rangeStart?' · 读取范围 '+result.rangeStart+' 至 '+result.rangeEnd:'');
  const selected=Number(select.value),rows=(result.rows||[]).filter(x=>Number(x.equipmentId)===selected&&x.start<Date.parse(plusDays(end,1)+'T00:00:00+08:00')&&x.end>Date.parse(start+'T00:00:00+08:00'));
  const key=JSON.stringify([start,select.value,result.status,result.rows,range,today,siteAllDay,new Date(now+28800000).getUTCHours()]);
  if(key!==siteKey){siteKey=key;const root=$('#site-calendar');root.replaceChildren();const mins=[];
    for(const x of rows){for(let i=0;i<7;i++){const from=Date.parse(plusDays(start,i)+'T00:00:00+08:00'),to=from+86400000;if(x.start<to&&x.end>from)mins.push([Math.max(0,(x.start-from)/60000),Math.min(1440,(x.end-from)/60000)]);}}
    let begin=mins.length?Math.max(0,Math.floor(Math.min(...mins.map(x=>x[0]))/60)-1):8,finish=mins.length?Math.min(24,Math.ceil(Math.max(...mins.map(x=>x[1]))/60)+1):21;
    if(today>=start&&today<=end){const h=new Date(now+28800000).getUTCHours();begin=Math.min(begin,Math.max(0,h-1));finish=Math.max(finish,Math.min(24,h+2));}
    if(siteAllDay){begin=0;finish=24;}siteHourStart=begin;root.style.gridTemplateRows=`44px ${(finish-begin)*56}px`;
    const corner=make('div','site-corner','时间');root.append(corner);const week=['周日','周一','周二','周三','周四','周五','周六'];
    const covered=d=>range?(Array.isArray(range.days)?range.days.includes(d):d>=range.start&&d<=range.end):result.rangeStart?d>=result.rangeStart&&d<=result.rangeEnd:true;
    for(let i=0;i<7;i++){const d=plusDays(start,i),head=make('div','site-day-head');head.dataset.date=d;head.append(make('strong','',week[i]),make('span','',d.slice(5).replace('-','/')));if(!covered(d)){head.classList.add('uncached');head.title='该日期尚无完整缓存；仅显示已有记录';}root.append(head);}
    const axis=make('div','site-time-axis');for(let h=begin;h<finish;h++){const label=make('span','',String(h).padStart(2,'0')+':00');label.style.top=((h-begin)*56)+'px';axis.append(label);}root.append(axis);
    for(let i=0;i<7;i++){const d=plusDays(start,i),midnight=Date.parse(d+'T00:00:00+08:00'),from=midnight+begin*3600000,to=midnight+finish*3600000,column=make('div','site-day-column'),events=rows.filter(x=>x.start<to&&x.end>from).sort((a,b)=>a.start-b.start||a.end-b.end),laneEnds=[],position=[];column.dataset.date=d;
      for(const x of events){const a=Math.max(x.start,from),b=Math.min(x.end,to);let lane=laneEnds.findIndex(t=>t<=a);if(lane<0)lane=laneEnds.length;laneEnds[lane]=b;position.push({x,a,b,lane});}
      const lanes=Math.max(1,laneEnds.length);for(const {x,a,b,lane} of position){const card=make('button','site-event site-event-'+x.membership);card.type='button';card.style.top=((a-from)/1800000*28)+'px';card.style.height=Math.max(20,(b-a)/1800000*28)+'px';card.style.left=(lane*100/lanes)+'%';card.style.width=(100/lanes)+'%';const text=fmt(x.start).slice(0,5)+'–'+fmt(x.end).slice(0,5);card.title=`${text} ${x.owner} · ${{ours:'本团队',other:'非本团队',unknown:'待确认'}[x.membership]||'待确认'}`;card.setAttribute('aria-label',card.title);card.append(make('span','site-event-time',text),make('strong','site-event-owner',x.owner));card.addEventListener('click',()=>showSiteDetail(x));column.append(card);}root.append(column);}
    updateSiteClock(now,true);
    const scrollKey=start+'|'+selected+'|'+siteAllDay;if(scrollKey!==siteScrollKey&&!loading){siteScrollKey=scrollKey;const meaningful=mins.filter(x=>x[0]>=360),focus=meaningful.length?Math.min(...meaningful.map(x=>x[0])):mins.length?Math.min(...mins.map(x=>x[0])):480;$('#site-calendar-scroll').scrollTop=Math.max(0,(focus-begin*60-30)/30*28);}
  }
  $('#site-empty').hidden=loading||rows.length>0;$('#site-empty').textContent=checked?'该周暂未缓存预约记录，可查看缓存范围内日期':'尚无预约缓存，今日将自动更新，也可点击“立即更新”';
  const errors=$('#site-errors');errors.hidden=!result.errors?.length;errors.replaceChildren();for(const message of result.errors||[])errors.append(make('p','',message));
}
function updateSiteClock(now=Date.now()+offset,force=false){
  const hour=day(now)+'|'+new Date(now+28800000).getUTCHours();if(!force&&siteClockHour!==hour){siteClockHour=hour;renderSite();return;}siteClockHour=hour;
  const second=Math.floor(now/1000);if(!force&&siteClockSecond===second)return;siteClockSecond=second;const today=day(now),minutes=(now-Date.parse(today+'T00:00:00+08:00'))/60000;
  for(const e of document.querySelectorAll('.site-day-head,.site-day-column')){e.classList.toggle('today',e.dataset.date===today);e.classList.toggle('past',e.dataset.date<today);}
  for(const e of document.querySelectorAll('.site-now-line,.site-current-slot'))if(e.parentElement.dataset.date!==today)e.remove();
  const column=[...document.querySelectorAll('.site-day-column')].find(e=>e.dataset.date===today);if(!column)return;
  let slot=column.querySelector('.site-current-slot');if(!slot){slot=make('div','site-current-slot');slot.setAttribute('aria-hidden','true');column.append(slot);}slot.style.top=((Math.floor(minutes/30)*30-siteHourStart*60)/30*28)+'px';
  let line=column.querySelector('.site-now-line');if(!line){line=make('div','site-now-line');line.append(make('span','site-now-label'));column.append(line);}line.style.top=((minutes-siteHourStart*60)/30*28)+'px';line.firstElementChild.textContent='现在 '+fmt(now).slice(0,8);line.setAttribute('aria-label','当前时间 '+fmt(now).slice(0,8));
}
function showSiteDetail(x){siteDetail=x;$('#site-detail-text').textContent=`${x.equipmentName} · ${fmt(x.start,true).slice(0,16)}–${fmt(x.end,true).slice(0,16)} · ${x.owner} · ${{ours:'本团队',other:'非本团队',unknown:'待确认'}[x.membership]||'待确认'}`;$('#site-detail-add').hidden=x.membership==='ours'||!x.profileId||!x.owner||x.owner==='未显示';$('#site-detail').showModal();}
$('#site-detail-close').addEventListener('click',()=>$('#site-detail').close());
$('#site-detail-add').addEventListener('click',()=>{if(!siteDetail)return;const x=siteDetail;$('#site-detail').close();const existing=(state.config.teamMembers||[]).find(m=>m.name===x.owner&&!m.profileId);editTeam(existing||{name:x.owner,profileId:x.profileId});if(existing)$('#team-form').elements.profileId.value=x.profileId;});
$('#refresh-site').addEventListener('click',()=>startSiteRead(true));
let accountsSignature;
function renderAccounts() {
  if(dirty.has('account-toggle')) return;
  const signature=JSON.stringify(state.accounts);if(signature===accountsSignature)return;accountsSignature=signature;
  const root=$('#account-table'); root.replaceChildren(); $('#accounts-empty').hidden=state.accounts.length>0;
  for(const a of state.accounts) {
    const row=make('tr'), enabled=make('input'); enabled.type='checkbox'; enabled.checked=a.enabled; enabled.setAttribute('aria-label','启用 '+a.username);
    enabled.addEventListener('change',()=>{ const value=enabled.checked; autosave('account-toggle',()=>api('accounts',{id:a.id,username:a.username,enabled:value}),0); });
    const cell=make('td');cell.append(enabled,make('span','small',a.enabled?'已加入随机账号池':'已停用'));
    const actions=make('td'); actions.append(button('编辑',()=>editAccount(a)),button('测试登录',async()=>{ toast('正在后台检测登录…'); const r=await api(`accounts/${a.id}/test-login`,{});toast(r.message); }));
    const owner=make('td');owner.append(make('strong','',a.owner||'未备注使用人'),make('span','small',a.hasPassword?'密码已加密保存':'需补录密码'));
    row.append(owner,make('td','',a.username),cell,actions);root.append(row);
  }
}
let teamSignature;
function renderTeam(){const members=state.config.teamMembers||[],key=JSON.stringify(members);if(key===teamSignature)return;teamSignature=key;const root=$('#team-table');root.replaceChildren();$('#team-empty').hidden=members.length>0;for(const m of members){const row=make('tr'),actions=make('td');actions.append(button('编辑',()=>editTeam(m)),button('移除',async()=>{if(!confirm(`确定移除团队人员“${m.name}”？`))return;await api('team',{id:m.id},'DELETE');await refresh();toast('已移除团队人员');}));row.append(make('td','',m.name),make('td','',m.profileId||'按姓名匹配'),actions);root.append(row);}}
function editTeam(member){const f=$('#team-form');f.reset();f.elements.id.value=member?.id||'';f.elements.name.value=member?.name||'';f.elements.profileId.value=member?.profileId||'';$('#team-title').textContent=member?.id?'编辑团队人员':'添加团队人员';$('#team-dialog').showModal();}
$('#add-team').addEventListener('click',()=>editTeam());for(const id of ['close-team','cancel-team'])$('#'+id).addEventListener('click',()=>$('#team-dialog').close());
$('#team-form').addEventListener('submit',async e=>{e.preventDefault();const f=e.currentTarget;try{await api('team',{...(f.elements.id.value?{id:f.elements.id.value}:{}),name:f.elements.name.value,profileId:f.elements.profileId.value});$('#team-dialog').close();await refresh();toast('团队人员已保存');}catch(error){toast(error.message,true);}});
function renderPlan(report) {
  const root = $('#plan-list');
  $('#stat-windows').textContent = report.assignedWindows ?? 0;
  const collapsed = new Set([...root.querySelectorAll('.plan-group:not([open])')].map(group => group.dataset.windowId));
  root.replaceChildren();
  $('#plan-release-date').textContent = report.releaseDate + ' 开放';
  const recorded = new Set(report.recordedJobIds);
  const slots = report.rows.filter(j => (j.selected && j.equipmentEnabled !== false) || recorded.has(j.id));
  const windowIds = new Set(state.windows.map(window => window.id));
  for (const window of [...state.windows, null]) {
    const list = slots.filter(j => window ? j.windowId === window.id : !windowIds.has(j.windowId));
    if (!list.length) continue;
    list.sort((a, b) => a.start.localeCompare(b.start) || (a.equipmentOrder || 0) - (b.equipmentOrder || 0));
    const count = test => list.filter(test).length;
    const total = count(j => !['disabled', 'skipped'].includes(j.status));
    const confirmed = count(j => jobTone(j)==='good');
    const counts = [
      ['失败', count(j => jobTone(j)==='bad'), 'bad'],
      ['需核对', count(j => j.status==='needs_review'), 'review'],
      ['待恢复', count(j => ['waiting', 'running'].includes(j.recovery?.state)), 'review'],
      ['等待开放', count(j => j.status==='prewarm_wait'), 'muted'],
      ['跳过', count(j => j.status==='skipped'), 'muted'],
    ];
    const result = make('span', 'plan-result');
    if (total) result.append(make('span', confirmed?'good':'muted', `已确认 ${confirmed}/${total}`));
    for (const [label, number, tone] of counts) {
      if (number) result.append(make('span', tone, label + ' ' + number));
    }
    const times = [...new Set(list.map(j => j.windowLabel).filter(Boolean))];
    const owners = [...new Set(list.map(identity))];
    const group = make('details', 'plan-group'), head = make('summary', 'plan-group-head');
    group.dataset.windowId = window?.id || 'historical';
    group.open = !collapsed.has(group.dataset.windowId);
    const title = times.join(' / ') || (window ? window.start+'–'+window.end : '历史时段');
    head.append(make('strong', '', title), make('small', 'muted', owners.join('、')), result);
    group.append(head);
    for (const job of list) group.append(renderPlanSlot(job, recorded.has(job.id)));
    root.append(group);
  }
  if (!root.childElementCount) root.append(make('p', 'plan-empty muted', '所选日期暂无预约计划。'));
}

function renderPlanSlot(job, recorded) {
  const row = make('div', 'slot-row'), context = make('div', 'slot-context'), outcome = make('div', 'slot-outcome');
  const tone = jobTone(job), message = shortMessage(job.status==='needs_review' ? job.review?.message || job.message : job.message);
  const status = make('span', 'slot-status '+tone);
  const indicator = make('span', 'slot-indicator', { good:'✓', bad:'✕', review:'?', muted:'·' }[tone]);
  indicator.setAttribute('aria-hidden', 'true');
  status.append(indicator, make('span', '', jobLabel(job)));
  context.append(make('strong', '', job.start+'–'+job.end),
    make('span', 'muted', (job.equipment?.equipmentName || '历史设备')+' · '+identity(job)));
  outcome.append(status);
  if (recorded) outcome.append(button('查看执行记录', () => {
    showView('history', job.id);
    $('#history-title').focus();
  }));
  row.append(context, outcome);
  if (message && tone!=='good') row.append(make('small', 'slot-note', message));
  return row;
}

function renderBatchRebooking() {
  const batch = state.rebookingBatch;
  const count = state.rebookingCounts?.[$('#plan-date').value] || 0;
  const active = batchActive();
  const start = $('#batch-rebook'), stop = $('#batch-stop'), live = $('#batch-live');
  start.textContent = active?'批量处理中':batchStartPending?'正在启动…':`批量重新预约${count?'（'+count+'）':''}`;
  start.disabled = batchStartPending || active || state.pendingStart || !count;
  start.title = count ? '逐条核对所选日期的失败及需核对记录，确认空闲后补约' : '所选日期暂无失败或需核对记录';
  stop.hidden = live.hidden = !active;
  stop.disabled = batch?.state==='cancelling';
  if (!active) {
    if (watchedBatchId && batch?.id===watchedBatchId) toast(`批量重新预约${batchLabels[batch.state]}，结果见执行记录。`);
    watchedBatchId = null;
    return;
  }
  watchedBatchId = batch.id;
  const current = batch.items?.find(item => item.jobId===batch.currentJobId);
  const detail = batch.state==='cancelling' ? '正在停止' : current
    ? `正在处理 ${current.start}–${current.end} · ${current.equipmentName}`
    : batch.processed===batch.total ? '正在收尾' : '等待下一条';
  const status = $('#batch-status');
  const caption = `${batch.date} · 已处理 ${batch.processed}/${batch.total} · ${detail}`;
  if (status.textContent!==caption) status.textContent = caption;
  const progress = $('#batch-progress');
  progress.max = Math.max(1, batch.total);
  progress.value = batch.processed;
}

let batchResultSignature;
function renderBatchResults() {
  const batch = state.rebookingBatch, panel = $('#batch-results');
  panel.hidden = !batch || Boolean(historyJobId);
  if (panel.hidden) return;
  const signature = JSON.stringify(batch);
  if (signature===batchResultSignature) return;
  batchResultSignature = signature;
  $('#batch-result-heading').textContent = `${batch.date} · ${batchLabels[batch.state]} · ${batch.processed}/${batch.total} 条`;
  const counts = [`补约成功 ${batch.booked}`, `已有预约 ${batch.existing}`, `需核对 ${batch.review}`, `失败 ${batch.failed}`, `跳过 ${batch.skipped}`];
  if (batch.remaining) counts.push((batchActive()?'剩余 ':'未处理 ') + batch.remaining);
  $('#batch-breakdown').textContent = counts.join(' · ');
  const stats = $('#batch-session-stats');
  const sessions = batch.sessionStats;
  stats.hidden = !sessions;
  if (sessions) stats.textContent = `登录 ${sessions.loginAttempts} 次 · 复用 ${sessions.reused} 次 · 重登 ${sessions.reconnects} 次`;
  const message = $('#batch-message');
  message.hidden = !batch.message || batch.state==='completed';
  message.textContent = batch.message || '';
  const rows = $('#batch-rows');
  rows.replaceChildren();
  const outcomes = {booked:'补约成功', exists:'已有预约，跳过', review:'需人工核对', failed:'处理失败', skipped:'已跳过'};
  const states = {queued:'等待处理', processing:'正在处理', done:'已处理'};
  for (const item of batch.items || []) {
    const label = outcomes[item.outcome] || ((batchActive() || item.state==='done') && states[item.state]) || '未处理';
    const tone = ['booked','exists'].includes(item.outcome)?'good':item.outcome==='failed'?'bad':item.outcome==='review'?'review':'muted';
    const row = make('tr');
    row.append(make('td', '', item.start+'–'+item.end), make('td', '', item.equipmentName), make('td', tone, label), make('td', '', item.message || '—'));
    rows.append(row);
  }
}
async function stopBatch(){try{await api('reviews/batch/cancel',{batchId:state.rebookingBatch.id});}finally{await refresh();}}

let windowSignature;
function renderWindows() {
  const root=$('#window-editor');
  const signature=JSON.stringify(state.config.windows);
  if(!dirty.has('windows')&&signature!==windowSignature){
    windowSignature=signature;root.replaceChildren();
    for(const w of state.windows){
      const e=make('div','window-edit'),text=make('div'),label=make('label','window-choice'),check=make('input');
      check.type='checkbox';check.dataset.windowId=w.id;check.checked=Boolean(state.config.windows.find(b=>b.id===w.id)?.enabled);check.setAttribute('aria-label','预约 '+w.start+'–'+w.end);
      label.append(check,make('strong','',w.start+' — '+w.end));text.append(label,make('p','','四次 × 30 分钟 · 窗口内使用同一账号'));
      const badge=make('strong',check.checked?'good window-choice-state':'muted window-choice-state',check.checked?'已选择':'不预约');
      const slots=make('div','window-slots');for(let i=0;i<4;i++){const rows=state.plan.filter(j=>j.date===state.plan[0]?.date&&j.windowId===w.id);if(rows[i])slots.append(make('span','',rows[i].start+'–'+rows[i].end));}
      check.addEventListener('change',()=>{
        const windows=[...root.querySelectorAll('input[data-window-id]')].map(c=>({id:c.dataset.windowId,enabled:c.checked}));
        badge.className=check.checked?'good window-choice-state':'muted window-choice-state';badge.textContent=check.checked?'已选择':'不预约';updateWindowCount();
        autosave('windows',()=>api('windows',{windows},'PUT'),0);
      });
      e.append(text,badge,slots);root.append(e);
    }
  }
  updateWindowCount();
}
function updateWindowCount(){
  const selected=document.querySelectorAll('#window-editor input:checked').length,n=state.accounts.filter(a=>a.enabled).length;
  $('#window-selection-count').textContent=`已选 ${selected} 个 / 启用 ${n} 个账号`;
  const warning=$('#window-selection-warning');warning.hidden=selected>0&&selected<=n;
  warning.textContent=!n?'请先在账号管理启用账号。':selected>n?'随机分配每个账号最多一个窗口。可在下方为剩余窗口手动选择账号。':'请勾选至少一个窗口后启动预约。';
}

let assignmentState, assignmentLoadKey, assignmentRequest=0, assignmentRenderKey;
async function loadAssignment(force=false){
  if(!state||!$('#assignment-date').value)return;
  const date=$('#assignment-date').value;
  const key=JSON.stringify([date,state.assignmentRevision,state.config.windows,state.config.dateWindows,state.config.equipments,state.bindings,state.accounts]);
  if(!force&&key===assignmentLoadKey)return;
  assignmentLoadKey=key;const request=++assignmentRequest;
  try{const result=await api('assignments/view',{date});if(request!==assignmentRequest||date!==$('#assignment-date').value)return;assignmentState=result;renderAssignment(force);}
  catch(e){if(request===assignmentRequest){assignmentLoadKey=null;$('#assignment-summary').textContent=e.message;}throw e;}
}
function renderAssignment(force=false){
  if(!state)return;
  const date=$('#assignment-date');date.removeAttribute('min');date.removeAttribute('max');
  const current=assignmentState;if(!current||current.date!==date.value)return;
  const key=JSON.stringify([current,state.accounts]);
  if(!force&&(key===assignmentRenderKey||[...dirty].some(k=>k.startsWith(`assignment:${current.date}:`))))return;
  assignmentRenderKey=key;
  const root=$('#assignment-table');root.replaceChildren();const selected=current.windows.filter(w=>w.enabled);
  $('#assignment-summary').textContent=`${current.date} 使用仪器 · ${selected.length}个窗口 · ${current.customWindows?'此日自定义窗口':'每日通用窗口'} · ${{auto:'每日随机',random:'已重新随机',manual:'已手动调整'}[current.mode]||'每日随机'}`;
  $('#reset-date-windows').hidden=!current.customWindows;$('#reset-date-windows').disabled=false;$('#reset-date-windows').title='';$('#rerandomize-accounts').disabled=!selected.length||!state.accounts.some(a=>a.enabled);
  for(const w of state.windows.filter(w=>current.windows.some(b=>b.id===w.id&&b.enabled))){
    const timing=[...new Set((current.deviceWindows||[]).flatMap(e=>e.windows.filter(x=>x.id===w.id&&x.enabled).map(x=>e.equipmentName+' '+x.start+'–'+x.end)))].join(' / ')||w.start+'–'+w.end;
    const row=make('tr'),isSelected=current.windows.some(b=>b.id===w.id&&b.enabled);
    const owner=make('select');owner.setAttribute('aria-label',w.start+'–'+w.end+' 使用人');
    const missing=make('option','','未分配账号');missing.value='';missing.disabled=true;owner.append(missing);
    for(const a of state.accounts.filter(a=>a.enabled||a.id===current.mapping[w.id])){const option=make('option','',(a.owner||'未备注使用人')+' / '+a.username);option.value=a.id;option.disabled=!a.enabled||!a.hasPassword;owner.append(option);}
    owner.value=current.mapping[w.id]||'';owner.disabled=!isSelected;
    owner.addEventListener('change',()=>{
      const accountId=owner.value,at=current.date;
      autosave(`assignment:${at}:${w.id}`,()=>changeAssignment('account',{date:at,windowId:w.id,accountId}),0);
    });
    const accountCell=make('td');accountCell.append(owner);
    const account=state.accounts.find(a=>a.id===current.mapping[w.id]);
    const ready=account?.enabled&&account.hasPassword;
    row.append(make('td','',timing),accountCell,make('td',ready?'good':'muted',ready?'已分配':account?'账号不可用':'待分配'));root.append(row);
  }
  if(!root.children.length){const row=make('tr'),cell=make('td','','请先在上方勾选每日预约窗口');cell.colSpan=3;row.append(cell);root.append(row);}
}
async function changeAssignment(route,data){
  if(!assignmentState||assignmentState.date!==data.date)throw new Error('目标日期已变化，请重新选择');
  ++assignmentRequest;
  try{const result=await api('assignments/'+route,{...data,revision:assignmentState.revision});assignmentState=result;assignmentLoadKey=null;toast(result.message);return result;}
  catch(e){await loadAssignment(true).catch(()=>{});throw e;}
}
$('#assignment-date').addEventListener('change',async()=>{try{await window.cellStationFlush();await loadAssignment(true);}catch(e){toast(e.message,true);}});
for(const [id,route] of [['rerandomize-accounts','randomize'],['reset-date-windows','reset-windows']])$('#'+id).addEventListener('click',async()=>{
  const button=$('#'+id);button.disabled=true;
  try{await window.cellStationFlush();await changeAssignment(route,{date:$('#assignment-date').value});await refresh();renderAssignment(true);}
  catch(e){toast(e.message,true);}finally{button.disabled=false;}
});

let historySignature;
function renderHistory() {
  const selection = state.historySelection?.id===historyJobId ? state.historySelection : null;
  const job = historyJobId && (selection ? selection.job : state.jobs.find(j => j.id===historyJobId));
  const jobs = historyJobId ? (job ? [job] : []) : state.jobs;
  const loading = historyJobId && !job && !selection;
  const signature = JSON.stringify([historyJobId, loading, jobs, batchActive(), [...reviewBusy]]);
  if (signature===historySignature) return;
  historySignature = signature;
  const root = $('#history-table');
  const expanded = new Set([...root.querySelectorAll('.timeline[open]')].map(e => e.dataset.id));
  root.replaceChildren();
  $('#history-all').hidden = !historyJobId;
  $('#history-empty').hidden = jobs.length>0;
  $('#history-empty-title').textContent = loading?'正在读取执行记录…':historyJobId?'找不到这条执行记录':'还没有执行记录';
  $('#history-count').textContent = historyJobId?'单条明细':jobs.length+' 条记录';
  for(const j of jobs) {
    const row=make('tr'),time=make('td');time.append(make('strong','',j.date+' '+j.start+'–'+j.end),make('span','small',j.equipment?.equipmentName||'历史仪器'));
    const detail=make('td','',shortMessage(j.message));detail.title=j.message||'';
    if(j.review?.message&&j.review.message!==j.message)detail.append(make('span','small '+(j.review.state==='verified'?'good':'review'),j.review.message));
    if(j.originalFailureMessage)detail.append(make('span','small','首次尝试：'+j.originalFailureMessage));
    if(j.recheckedAt)detail.append(make('strong','confirmation','复核读回确认 '+fmt(j.recheckedAt,true)));
    if(j.review?.state==='waiting')detail.append(make('span','small review',j.review.protocol>=2?(j.review.stage==='immediate'?'首次复核将在账号空闲后立即执行':j.review.stage==='rebook'?'将立即处理首次补约':'最终复核时间 '+fmt(j.review.nextAt,true)):'自动核对时间 '+fmt(j.review.nextAt,true)));
    for(const h of j.review?.history||[]){const name={manual_rebook:'重新预约前核对',immediate:'首次复核',post_rebook:'补约后即时复核',delayed:j.review?.protocol===3?'最终复核':'再次复核',manual:'手动复核',legacy:'旧版复核'}[h.stage]||'复核';const result={verified:'已确认预约',free:'时段空闲',occupied:'已被非团队账号占用',unclear:'预约归属待确认',error:'查询失败'}[h.outcome]||'未确认';detail.append(make('span','small '+(h.outcome==='verified'?'good':'review'),`${name} ${fmt(h.checkedAt,true)} · ${result}`));}
    if(j.review?.rebooking){const r=j.review.rebooking;detail.append(make('span','small review','首次补约：'+(r.message||r.state)+(r.submittedAt?' · 提交 '+fmt(r.submittedAt,true):'')+' · 最多额外提交一次'));}
    if(j.recovery?.state==='waiting')detail.append(make('span','small review','下次登录重试 '+fmt(j.recovery.nextAt,true)));
    if(j.manualRebooking){const r=j.manualRebooking;detail.append(make('span','small '+(['success','already_exists'].includes(r.state)?'good':'review'),`手动重新预约 · ${fmt(r.startedAt,true)} · ${r.message||({checking:'正在核对并准备',saving:'正在保存'}[r.state]||r.state)}`));if(r.submittedAt)detail.append(make('span','small','手动保存调用 '+fmt(r.submittedAt,true)));if(r.confirmedAt)detail.append(make('strong','confirmation','手动预约确认 '+fmt(r.confirmedAt,true)));}
    if(j.manualRebooking?.previousMessage)detail.append(make('span','small','重新预约前结果：'+j.manualRebooking.previousMessage));
    if(j.manualRebookingHistory?.length){const h=make('details','timeline');h.append(make('summary','','查看此前手动重新预约记录'));for(const r of j.manualRebookingHistory)h.append(make('p','small',`${fmt(r.startedAt,true)} · ${r.message||r.state}${r.confirmedAt?' · 确认 '+fmt(r.confirmedAt,true):''} · 操作前结果：${r.previousMessage||'未记录'}`));detail.append(h);}
    if (j.previousAccountAttempts?.length) {
      const history = make('details','timeline');
      history.append(make('summary','','查看换号前的预约记录'));
      for (const attempt of j.previousAccountAttempts) {
        history.append(make('p','small',`${attempt.accountLabel || '原账号'} · ${labels[attempt.status] || attempt.status} · ${attempt.message || '无结果说明'}`));
        if (attempt.originalFailureMessage) history.append(make('p','small',attempt.originalFailureMessage));
      }
      detail.append(history);
    }
    if(needsAction(j))detail.append(reviewActions(j));
    if(j.savingAt) detail.append(make('span','small',(j.manualRebooking?'原始保存调用 ':'保存调用 ')+fmt(j.savingAt,true)));
    if(j.confirmedAt) detail.append(make('strong','confirmation','网站读回确认 '+fmt(j.confirmedAt,true)),make('span','small',`开放→确认 ${j.confirmationDelayMs} ms · 保存→确认 ${j.submissionToConfirmationMs ?? '—'} ms`));
    if(j.reservationId) detail.append(make('span','small','预约编号 '+j.reservationId));
    const timeline=make('details','timeline'),summary=make('summary','','查看步骤时间与耗时（毫秒）');timeline.dataset.id=j.id;timeline.open=expanded.has(j.id);timeline.append(summary);
    for(const t of j.timeline||[]) { const line=make('div','timeline-row');line.append(make('time','',fmt(t.at,true)),make('b','',t.step==='account_reassigned'?'更换预约账号':steps[t.step]||t.step),make('span','',t.detail),make('span','mono',`+${t.elapsedMs.toFixed(3)} ms`));timeline.append(line); } if(!(j.timeline||[]).length)timeline.append(make('p','muted','旧版记录未采集步骤时间。'));detail.append(timeline);
    const diagnosticId = j.diagnosticId || j.diagnosticIds?.at(-1);
    if(diagnosticId){time.append(button('查看诊断截图',()=>showFailure(j,diagnosticId)));detail.append(button('导出诊断ZIP',async()=>exportResult(await api('diagnostics/export',{jobId:j.id,diagnosticId}))));}
    row.append(time,make('td','',identity(j)),make('td','mono',fmt(j.releaseAt,true)),make('td','status-'+j.status+' '+jobTone(j),jobLabel(j)),detail);root.append(row);
  }
}
let failureSelection;
async function showFailure(job, selected = job.diagnosticId) {
  const dialog = $('#failure-dialog');
  if (!dialog.open) dialog.showModal();
  $('#failure-image').hidden = true; $('#failure-empty').hidden = false; $('#failure-empty').textContent = '正在读取诊断截图…';
  const response = await fetch('/api/diagnostics/' + selected);
  const report = await response.json(); if (!response.ok) { $('#failure-empty').textContent = report.error; return; }
  failureSelection = report.id;
  $('#failure-review-actions').replaceChildren(reviewActions(job));
  $('#failure-caption').textContent = `${job.date || ''} ${job.start || ''}–${job.end || ''} · ${identity(job)} · ${report.phase}`;
  $('#failure-detail').textContent = `${fmt(Date.parse(report.at), true)} · ${report.error}`;
  const attempts = $('#failure-attempts'); attempts.replaceChildren();
  const ids = [...new Set([...(job.diagnosticIds || []), job.diagnosticId].filter(Boolean))];
  ids.forEach((id, i) => attempts.append(button(`第${i + 1}次诊断`, () => showFailure(job, id), 'button subtle')));
  if (report.imageUrl) { $('#failure-image').src = report.imageUrl; $('#failure-image').hidden = false; $('#failure-empty').hidden = true; }
  else $('#failure-empty').textContent = report.screenshotError || '本次失败时浏览器尚未启动或已经关闭，未能生成截图；诊断原因已保留。';
}
$('#close-failure').addEventListener('click', () => $('#failure-dialog').close());
$('#failure-export').addEventListener('click', async () => { try { exportResult(await api('diagnostics/export', { diagnosticId: failureSelection })); } catch (e) { toast(e.message, true); } });
function renderHealth() {
  const op=state.operations,check=op?.health,local=op?.startup;
  $('#startup-check').textContent=local?`程序打开前必要自检：${local.status==='pass'?'通过':'未通过'} · ${local.items.map(i=>i.title+' '+(i.status==='pass'?'✓':'×')).join('；')}`:'本地必要自检将在桌面程序打开前运行。';
  $('#health-status').textContent=check?.running?'正在检测…':check?.canStart?(check.status==='warning'?'可启动调度；网站或登录提示见下方':'检测通过，可启动调度'):check?.status==='fail'?'检测失败，请检查下列项目':'可直接启动等待；网站和账号在实际任务准备时检查';
  $('#run-healthcheck').disabled=Boolean(check?.running||state.config.enabled);$('#cancel-start').hidden=!(state.pendingStart||controlPending);
  const root=$('#health-items');root.replaceChildren(); for(const item of check?.items||[]) { const e=make('div','health-item '+item.status);e.append(make('b','',item.title),make('span','',item.status==='pass'?'通过':item.status==='fail'?'失败':item.status==='warn'?'提示':'检查中'),make('p','',item.detail));if(item.diagnosticId)e.append(button('查看诊断截图',()=>showFailure({date:'自检',accountLabel:item.title,diagnosticId:item.diagnosticId})));root.append(e); }
}
let activitySignature;
function renderActivity() {
  const events = state.events.slice(0,5), sessions = state.scheduledSessions;
  $('#history-activity').hidden = Boolean(historyJobId) || (!events.length && !sessions);
  const signature = JSON.stringify([events, sessions]);
  if (signature===activitySignature) return;
  activitySignature = signature;
  const stats = $('#scheduled-session-status');
  stats.hidden = !sessions;
  if (sessions) stats.textContent = `本次定时预约 · 登录 ${sessions.loginAttempts} 次 · 复用 ${sessions.reused} 次 · 重登 ${sessions.reconnects} 次`;
  const root = $('#activity-list');
  root.replaceChildren();
  for (const event of events) {
    const row = make('div','activity-item');
    row.append(make('p','',event.message), make('time','',fmt(Date.parse(event.at),true)));
    root.append(row);
  }
}
function renderExclusions(){const root=$('#exclusion-list');root.replaceChildren();for(const [i,e] of state.config.exclusions.entries()){const row=make('div','exclusion-entry');row.append(make('b','',e.date+' · '+(e.windowIds.length===5?'整天':e.windowIds.map(id=>state.windows.find(w=>w.id===id)?.start).join('、'))),make('span','',e.reason),button('移除',async()=>{await api('exclusions',{entries:state.config.exclusions.filter((_,n)=>n!==i)},'PUT');await refresh();}));root.append(row);} }
function updateClock(){if(!state)return;const now=Date.now()+offset;syncDates(now);updateSiteClock(now);renderAutomaticState(now);$('#clock').textContent=fmt(now);const next=state.plan.find(j=>j.available&&j.releaseAt>now&&!['success','already_exists'].includes(state.jobs.find(r=>r.id===j.id)?.status));$('#stat-next').textContent=next?fmt(next.releaseAt).slice(0,5):'—';$('#stat-next-sub').textContent=next?day(next.releaseAt)+' · '+identity(next):'启用账号后生成计划';$('#next-countdown').textContent=next?'距开放 '+Math.floor((next.releaseAt-now)/60000)+' 分钟':'';}
function editAccount(a){const f=$('#account-form');f.reset();f.elements.id.value=a?.id||'';f.elements.username.value=a?.username||'';f.elements.username.readOnly=Boolean(a);f.elements.owner.value=a?.owner||'';f.elements.enabled.checked=a?a.enabled:state.accounts.filter(x=>x.enabled).length<5;f.elements.password.required=!a;f.elements.password.placeholder=a?'留空保留密码；输入后移开自动保存':'输入密码以添加账号';$('#account-dialog-title').textContent=a?'编辑账号 · 自动保存':'添加账号';$('#save-account-button').hidden=Boolean(a);$('#password-note').textContent=a?'使用人、密码及启用状态在修改后自动保存，无需确认。':'填写登录账号与密码后点击添加。最多同时启用5个账号。';$('#account-dialog').showModal();}
function editField(name){const f=$('#account-form');if(!f.elements.id.value)return;const input={id:f.elements.id.value,username:f.elements.username.value};input[name]=name==='enabled'?f.elements.enabled.checked:f.elements[name].value;if(name==='password'&&!input.password)return;autosave('account-'+name,async()=>{await api('accounts',input);if(name==='password')f.elements.password.value='';},name==='password'?0:450);}
$('#account-form').elements.owner.addEventListener('input',()=>editField('owner'));
$('#account-form').elements.enabled.addEventListener('change',()=>editField('enabled'));
$('#account-form').elements.password.addEventListener('change',()=>editField('password'));
for(const id of ['close-dialog','cancel-dialog'])$('#'+id).addEventListener('click',async()=>{try{await window.cellStationFlush();$('#account-dialog').close();}catch(e){toast(e.message,true);}});
$('#account-dialog').addEventListener('cancel',e=>{e.preventDefault();$('#close-dialog').click();});
$('#account-form').addEventListener('submit',async e=>{e.preventDefault();const f=e.currentTarget;try{const data={username:f.elements.username.value,owner:f.elements.owner.value,password:f.elements.password.value,enabled:f.elements.enabled.checked};await api('accounts',data);f.elements.password.value='';$('#account-dialog').close();await refresh();toast('账号已添加');}catch(e){toast(e.message,true);}});
$('#add-account').addEventListener('click',()=>editAccount());$('#empty-add-account').addEventListener('click',()=>editAccount());
function showView(name, jobId = null) {
  view = name;
  historyJobId = jobId;
  const node = document.querySelector(`.nav[data-view="${name}"]`);
  document.querySelectorAll('.nav').forEach(n => n.classList.toggle('active', n===node));
  document.querySelectorAll('.view').forEach(n => n.classList.toggle('active', n.id==='view-'+view));
  const title = node.textContent.replace(/[◈◉◎▦⊘≡✓⚙0-9]/g,'').trim();
  $('#page-title').textContent = $('#breadcrumb').textContent = title;
  const descriptions = {
    overview:'查看下一次开放时间和所选日期的各时段结果。',
    history:'逐条查看预约结果、核对和补约记录。',
    settings:'修改后自动保存，后续任务使用新配置。',
    accounts:'管理预约账号、时段与每日分配。',
  };
  $('#page-description').textContent = descriptions[view] || '';
  if (view==='history' && state) {
    renderHistory(); renderBatchResults(); renderActivity();
    if (jobId) refresh();
  }
  if (view==='site') startSiteRead();
  if (view==='accounts') loadAssignment().catch(e=>toast(e.message,true));
  loadDaily(true);
}
$('#booking-result-record').addEventListener('click', event => {
  showView('history', event.currentTarget.dataset.jobId);
  $('#history-title').focus();
});
for (const node of document.querySelectorAll('.nav')) node.addEventListener('click', () => showView(node.dataset.view));
$('#history-all').addEventListener('click', () => {
  showView('history');
  $('#history-title').focus();
});
async function control(enabled){await window.cellStationFlush();if(enabled){controlPending=true;render();}try{await api('control',{enabled});toast(enabled?'调度已启动；实际任务准备时连接网站并登录':'调度已暂停');}finally{controlPending=false;await refresh();}}
$('#control-button').addEventListener('click',()=> (batchActive()?stopBatch():control(!(state.config.enabled||state.pendingStart||controlPending||state.jobs.some(j=>['checking','saving'].includes(j.manualRebooking?.state))))).catch(e=>toast(e.message,true)));
$('#cancel-start').addEventListener('click',()=>control(false).catch(e=>toast(e.message,true)));
$('#plan-date').addEventListener('change', () => {
  if (!state) return;
  renderBatchRebooking();
  loadDaily();
});
$('#batch-rebook').addEventListener('click', async () => {
  if (batchStartPending || batchActive()) return;
  const date = $('#plan-date').value;
  batchStartPending = true;
  renderBatchRebooking();
  try {
    await window.cellStationFlush();
    const {batch} = await api('reviews/batch/start', {date, requestId:crypto.randomUUID()});
    watchedBatchId = batch.id;
  } catch (error) {
    toast(error.message, true);
  } finally {
    batchStartPending = false;
    await refresh();
  }
});
$('#batch-stop').addEventListener('click',()=>stopBatch().catch(e=>toast(e.message,true)));
for(const [id,key] of [['setting-autostart','autoStart'],['setting-start-booking','startBookingOnLaunch'],['setting-resume','resumeSchedule'],['setting-notifications','failureNotifications']])$('#'+id).addEventListener('change',()=>{const value=$('#'+id).checked;autosave('desktop-'+key,()=>api('desktop/settings',{[key]:value},'PUT'),0);});
$('#repair-startup').addEventListener('click',()=>autosave('desktop-autoStart',()=>api('desktop/settings',{autoStart:true},'PUT'),0));
$('#setting-theme').addEventListener('change',()=>{theme();const value=$('#setting-theme').value;autosave('theme',()=>api('theme',{theme:value},'PUT'),0);});
$('#setting-catch-up').addEventListener('change',()=>{const enabled=$('#setting-catch-up').checked;autosave('catch-up',()=>api('catch-up',{enabled},'PUT'),0);});
$('#setting-review-rebook').addEventListener('change',()=>{const enabled=$('#setting-review-rebook').checked;autosave('review-rebook',()=>api('review-rebook',{enabled},'PUT'),0);});
function saveReviewPolicy(){const e=$('#setting-review-interval'),value=Number(e.value);if(!e.value||!e.checkValidity()||!Number.isSafeInteger(value)||value<1){const pending=timers.get('review-policy');if(pending)clearTimeout(pending.timer);timers.delete('review-policy');revisions.set('review-policy',(revisions.get('review-policy')||0)+1);dirty.add('review-policy');saveErrors.set('review-policy','复核等待时间需为正整数秒');savedState();return;}autosave('review-policy',()=>api('review-policy',{retryIntervalSeconds:value},'PUT'));}
$('#setting-review-interval').addEventListener('input',saveReviewPolicy);
function saveRetries(){const a=$('#setting-task-retries'),b=$('#setting-captcha-retries');if(!a.value||!b.value||!a.checkValidity()||!b.checkValidity()){const pending=timers.get('retry');if(pending)clearTimeout(pending.timer);timers.delete('retry');revisions.set('retry',(revisions.get('retry')||0)+1);dirty.add('retry');saveErrors.set('retry','重试次数需为0至20的整数');savedState();return;}const policy={taskRetries:Number(a.value),captchaRetries:Number(b.value)};autosave('retry',()=>api('retry-policy',policy,'PUT'));}
for(const id of ['setting-task-retries','setting-captcha-retries'])$('#'+id).addEventListener('input',saveRetries);
function saveRetention(){
  const a=$('#setting-compress-days'),b=$('#setting-delete-days'),policy={enabled:$('#setting-retention-enabled').checked,compressAfterDays:Number(a.value),deleteAfterDays:Number(b.value)};
  if(!a.value||!b.value||!a.checkValidity()||!b.checkValidity()||policy.deleteAfterDays<=policy.compressAfterDays){const pending=timers.get('retention');if(pending)clearTimeout(pending.timer);timers.delete('retention');revisions.set('retention',(revisions.get('retention')||0)+1);dirty.add('retention');saveErrors.set('retention','清理天数必须大于压缩天数');savedState();return;}
  autosave('retention',()=>api('retention-policy',policy,'PUT'));
}
$('#setting-retention-enabled').addEventListener('change',saveRetention);
for(const id of ['setting-compress-days','setting-delete-days'])$('#'+id).addEventListener('input',saveRetention);
$('#equipment-search').addEventListener('click',async()=>{const button=$('#equipment-search');button.disabled=true;$('#equipment-results').textContent='正在后台登录并检索…';try{const result=await api('equipment/search',{name:$('#equipment-query').value});const root=$('#equipment-results');root.replaceChildren();if(!result.candidates.length)root.textContent='未找到仪器，请检查完整名称。';for(const c of result.candidates)root.append(windowButton(c));}catch(e){$('#equipment-results').textContent=e.message;toast(e.message,true);}finally{button.disabled=false;}});
function windowButton(c){return button(c.equipmentName+' · 编号'+c.equipmentId+' · 添加',async()=>{await api('equipments',{equipments:[...state.config.equipments,c]},'PUT');$('#equipment-results').textContent='设备已添加，可在列表中调整预约顺序。';await refresh();},'button subtle device-result');}
$('#run-healthcheck').addEventListener('click',async()=>{try{await api('healthcheck',{accounts:true});await refresh();}catch(e){toast(e.message,true);}});
$('#test-notification').addEventListener('click',async()=>{try{toast((await api('desktop/test-notification',{})).message);}catch(e){toast(e.message,true);}});
$('#quit-desktop').addEventListener('click',async()=>{try{await window.cellStationFlush();await api('desktop/quit',{});}catch(e){toast(e.message,true);}});
$('#exclusion-form').addEventListener('submit',async e=>{e.preventDefault();const w=$('#exclusion-window').value;try{await api('exclusions',{entries:[...state.config.exclusions,{date:$('#exclusion-date').value,windowIds:w==='all'?state.windows.map(w=>w.id):[w],reason:$('#exclusion-reason').value||'临时跳过'}]},'PUT');await refresh();toast('跳过规则已保存');}catch(e){toast(e.message,true);}});
function renderSummary(report) {
  $('#summary-stats').textContent = [
    `成功 ${report.success}`, `已存在 ${report.alreadyExists}`, `失败 ${report.failed}`,
    `已错过 ${report.missed || 0}`, `待核对 ${report.uncertain}`, `待网站恢复 ${report.recovering || 0}`,
    `待执行 ${report.pending}`, `跳过 ${report.skipped}`,
  ].join(' · ');
  const accounts = $('#summary-accounts');
  accounts.replaceChildren();
  for (const account of report.byAccount) {
    const row = make('tr');
    row.append(make('td', '', identity(account)), make('td', '', account.plannedMinutes/60), make('td', '', account.confirmedHours));
    accounts.append(row);
  }
  if (!report.byAccount.length) {
    const row = make('tr'), empty = make('td','muted','所选日期暂无账号分配。');
    empty.colSpan = 3;
    row.append(empty);
    accounts.append(row);
  }
  $('#plan-summary').hidden = false;
}

function showDailyPlaceholder(message) {
  $('#stat-windows').textContent = '—';
  $('#plan-release-date').textContent = '';
  $('#plan-list').replaceChildren(make('p','plan-empty muted',message));
  $('#plan-summary').hidden = true;
}

async function loadDaily(force = false) {
  if (!state || view!=='overview') return;
  const input = $('#plan-date');
  const date = input.value, config = state.config;
  const batch = state.rebookingBatch?.date===date ? state.rebookingBatch : null;
  const key = JSON.stringify([date, config.equipments, config.windows, config.dateWindows?.[date],
    config.exclusions, state.assignmentRevision, state.accounts, state.jobs.filter(j => j.date===date),
    batch?.id, batch?.state, batch?.processed]);
  if (!force && key===dailyKey) return;
  dailyKey = key;
  const request = ++dailyRequest;
  const current = () => request===dailyRequest && view==='overview' && date===input.value;
  if (dailyDate!==date) {
    dailyDate = date;
    $('#plan-export-path').textContent = '';
    showDailyPlaceholder(date ? '正在读取预约计划…' : '请选择目标预约日期。');
  }
  if (!date) return;
  try {
    const report = await api('summary',{date});
    if (!current()) return;
    renderPlan(report);
    renderSummary(report);
  } catch {
    if (current()) {
      dailyKey = undefined;
      showDailyPlaceholder('读取预约计划失败，稍后自动重试。');
    }
  }
}
function exportResult(r){$('#last-export').textContent=(r.files||[r.file]).join('\n');toast('已导出至本机文件夹');}
$('#export-summary').addEventListener('click', async event => {
  const action = event.currentTarget, date = $('#plan-date').value;
  action.disabled = true;
  try {
    const result = await api('summary/export', {date});
    exportResult(result);
    if ($('#plan-date').value===date) $('#plan-export-path').textContent = result.files.join('\n');
  } catch (error) {
    toast(error.message, true);
  } finally {
    action.disabled = false;
  }
});
$('#export-backup').addEventListener('click',async()=>{
  const button=$('#export-backup');button.disabled=true;
  try{
    await window.cellStationFlush();const r=await api('backup/export',{chooseLocation:true});if(r.cancelled){toast('已取消导出，未生成新备份');return;}
    $('#backup-export-summary').textContent=`备份已保存 · ${r.accounts}个账号 · ${r.selectedWindows.length}个所选窗口 · ${r.customDates||0}天自定义时间段 · ${r.assignmentDays||0}天已调整分配`;
    $('#backup-export-path').textContent=r.file;$('#backup-export-result').hidden=false;$('#reveal-backup').hidden=!state.desktop;$('#last-export').textContent=r.file;toast('配置备份已保存');
  }catch(e){toast(e.message,true);}finally{button.disabled=false;}
});
$('#reveal-backup').addEventListener('click',async()=>{try{await api('backup/reveal',{});}catch(e){toast(e.message,true);}});
function clearRestore(){restoreToken=null;$('#restore-preview').hidden=true;$('#restore-preview').replaceChildren();$('#confirm-restore').hidden=true;$('#cancel-restore').hidden=true;}
$('#cancel-restore').addEventListener('click',()=>{clearRestore();toast('预览已取消，配置未修改');});
$('#restore-file').addEventListener('change',async e=>{
  clearRestore();$('#restore-result').hidden=true;const file=e.target.files?.[0];if(!file)return;
  try{
    await window.cellStationFlush();if(file.size>250000)throw new Error('备份文件超过250KB，请选择程序导出的配置JSON');
    let backup;try{backup=JSON.parse(await file.text());}catch{throw new Error('文件不是有效的JSON配置备份');}
    const r=await api('backup/preview',{backup});restoreToken=r.token;
    const root=$('#restore-preview');root.hidden=false;
    root.append(make('h3','','导入预览 · 尚未修改配置'),make('p','',file.name+' · 备份时间 '+(r.sourceCreatedAt?fmt(Date.parse(r.sourceCreatedAt),true):'旧版未记录')),
      make('p','',`新增 ${r.newAccounts} 个账号 · 更新 ${r.updatedAccounts} 个同名账号 · 保留 ${r.retainedAccounts} 个本机其他账号 · ${r.needsPassword} 个需重录密码`));
    const wrap=make('div','table-wrap'),table=make('table'),head=make('thead'),tr=make('tr');for(const text of ['账号 / 使用人','处理方式','密码处理','导入后状态'])tr.append(make('th','',text));head.append(tr);table.append(head);
    const body=make('tbody');for(const a of r.accountChanges){const row=make('tr');row.append(make('td','',a.username+(a.owner?' / '+a.owner:'')),make('td','',a.action),make('td','',a.password),make('td','',a.enabled?'启用':'停用'));body.append(row);}table.append(body);wrap.append(table);root.append(wrap);
    root.append(make('p','',`将替换：预约窗口 ${r.selectedWindows.join('、')||'未选择'}；跳过日期 ${r.exclusions} 条；预约重试 ${r.retryPolicy.taskRetries} 次；验证码重试 ${r.retryPolicy.captchaRetries} 次；最终复核等待 ${r.reviewPolicy.retryIntervalSeconds??r.reviewPolicy.retryIntervalMinutes*60} 秒；首次复核后补约 ${r.reviewRebookEnabled?'开启':'关闭'}；仪器 ${r.equipment}；主题 ${{light:'白天',dark:'黑夜',system:'随系统'}[r.theme]}。`),make('p','',`团队人员：${r.teamMembers} 人；本人账号：${state.accounts.find(a=>a.id===r.personalAccountId)?.username||'未选择'}；自动处理已开放计划：${r.catchUpEnabled?'开启':'关闭'}。`),make('p','',r.message));if(r.retentionPolicy)root.append(make('p','',`截图与文件日志：${r.retentionPolicy.enabled?'启用':'关闭'}自动维护，${r.retentionPolicy.compressAfterDays}天压缩、${r.retentionPolicy.deleteAfterDays}天清理。`));
    if(r.autoActivationPolicy)root.append(make('p','',`按计划自动开始：${r.autoActivationPolicy.enabled?'开启':'关闭'}；手动暂停等待 ${r.autoActivationPolicy.pauseSeconds} 秒。开启时，导入后的暂停也会在等待结束后自动恢复。`));
    if(r.equipmentSchedules?.length)for(const e of r.equipmentSchedules){const s=e.bookingSchedule;root.append(make('p','',e.equipmentName+' · '+(!s||s.dateMode==='all'?'不限日期':s.dateFrom+(s.dateMode==='range'?' 至 '+s.dateTo:''))+' · '+(s?.windows?s.windows.filter(w=>w.enabled).map(w=>w.start+'–'+w.end).join('、'):'跟随通用窗口')));}
    if(r.dateDetails?.length){const details=make('details','backup-date-plans'),summary=make('summary','',`查看单日调整：${r.customDates}天自定义时间段、${r.assignmentDays}天已保存分配`);details.append(summary);for(const d of r.dateDetails){details.append(make('p','',d.date+' · '+d.windows.join('、')+' · '+d.accounts.map(a=>(state.windows.find(w=>w.id===a.windowId)?.start||a.windowId)+' '+a.username).join('；')));}root.append(details);}
    if(r.selectionWarning)root.append(make('p','bad',r.selectionWarning));$('#confirm-restore').hidden=false;$('#cancel-restore').hidden=false;
  }catch(error){clearRestore();$('#restore-result').hidden=false;$('#restore-result').textContent='无法预览：'+error.message;toast(error.message,true);}finally{e.target.value='';}
});
$('#confirm-restore').addEventListener('click',async()=>{
  const button=$('#confirm-restore');button.disabled=true;
  try{await window.cellStationFlush();const r=await api('backup/restore',{token:restoreToken});clearRestore();const result=$('#restore-result');result.replaceChildren(make('strong','','配置导入成功'),make('p','',`${r.message} 合并${r.importedAccounts}个账号，${r.needsPassword}个需要重录密码，每日通用窗口${r.selectedWindows}个，单日自定义${r.customDates||0}天，已保存分配${r.assignmentDays||0}天。`),make('p','','导入前配置的恢复备份：'),make('p','export-path',r.previousBackup));result.hidden=false;await refresh();toast('配置已导入，请查看自动恢复状态');}
  catch(e){clearRestore();$('#restore-result').hidden=false;$('#restore-result').textContent='导入未完成：'+e.message+'。请重新选择文件预览。';toast(e.message,true);}finally{button.disabled=false;}
});
for(const [id,route] of [['open-exports','exports/open']])$('#'+id).addEventListener('click',async()=>{try{await api(route,{});}catch(e){toast(e.message,true);}});
function hashView(){
  const name=location.hash.slice(1).replace(/[^a-z]/g,'');
  document.querySelector(`.nav[data-view="${name==='windows'?'accounts':name}"]`)?.click();
}
window.addEventListener('focus',()=>{if(state)syncDates();});
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&state)syncDates();});
window.addEventListener('hashchange',hashView);hashView();refresh();setInterval(refresh,2000);setInterval(updateClock,100);
