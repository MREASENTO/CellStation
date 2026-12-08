'use strict';
const { generateJobs, assignmentWindows, shanghaiDate, addDays } = require('./schedule-logic.cjs');
const { recorder } = require('./timeline.cjs');
const { slotKey, equipmentList, equipmentJobAllowed } = require('./equipment.cjs');
const { safeError } = require('./support-files.cjs');
const TERMINAL = new Set(['success', 'already_exists', 'failed', 'needs_review', 'missed']);
const PREWARM_WAIT = 'prewarm_wait';
const retryable = error => /timeout|timed out|network|ERR_CONNECTION|ERR_NETWORK|ERR_INTERNET|ERR_NAME_NOT_RESOLVED|ECONNRESET|ETIMEDOUT|验证码|OCR|网络|超时/i.test(String(error?.message || error)) && !/占用|冲突|密码错误|账号.*锁定|无效|不匹配|尚未|暂停|超过|禁止.*重试|schema changed/i.test(String(error?.message || error));
const RECOVERY_INTERVAL = 5 * 60000;
const recoverable = error => error?.code==='AUTH_EXPIRED'||(/timeout|timed out|network|ERR_|ECONN|ETIMEDOUT|网络|超时|服务器|HTTP 5\d\d|登录未通过|登录准备已超过执行时间/i.test(String(error?.message || error)) && !/占用|冲突|密码错误|账号.*(锁定|禁用|不存在)|验证码\/OCR未通过|OCR 未返回|无效|不匹配|尚未|暂停|禁止.*重试|schema changed/i.test(String(error?.message || error)));
const saveAttempted = job => Boolean(job?.savingAt || ['save_click','save_request'].includes(
  job?.timeline?.findLast(e => ['save_click','save_request','scheduled_save_rejected'].includes(e.step))?.step
));
class Scheduler {
  constructor(store, worker, clock = Date.now) {
    this.store = store;
    this.worker = worker;
    this.clock = clock;
    this.busy = new Map();
    this.activeAccounts = new Map();
    this.prepared = new Map();
    this.stopping = false;
    this.timer = null;
    this.snapshots = new Map();
    this.releaseTimers = new Map();
    for(const job of Object.values(store.data.jobs))if(job.recovery?.state==='running'&&!['success','already_exists','needs_review'].includes(job.status)){const uncertain=saveAttempted(job);store.job(job,{status:uncertain?'needs_review':'failed',recovery:{...job.recovery,state:uncertain?'stopped':'waiting',nextAt:clock()+RECOVERY_INTERVAL}});}
  }
  plan(days = 7, includeDisabled = false, releaseDate = shanghaiDate(this.clock())) {
    const accounts = this.store.accounts();
    const existing = new Map(Object.values(this.store.data.jobs).map(j => [slotKey(j), j]));
    return generateJobs(this.store.data.config, accounts, releaseDate, days, true).map(job => {
      const record = existing.get(slotKey(job)) || this.store.data.jobs[this.store.data.equipmentReplacements?.[slotKey(job)]];
      if (record && record.id !== job.id) return { ...job, ...record, equipment: record.equipment || require('./equipment.cjs').defaultEquipment() };
      const mapping = this.store.assignment(job.date);
      const lockedId = mapping[job.windowId];
      if (!lockedId) return { ...job, accountId: null, accountOwner: '', accountLabel: '未分配账号', available: false };
      const account = accounts.find(a => a.id === lockedId);
      const window = require('./equipment.cjs').effectiveWindows(this.store.data.config,job.date,job.equipment).find(w => w.id === job.windowId);
      return { ...job, accountId: lockedId, accountLabel: account?.owner || account?.username || '账号不可用', accountOwner: account?.owner || '', available: Boolean(job.equipmentEnabled && window.enabled && account?.enabled && !job.skipped), locked: Boolean(this.store.data.bindings[`${job.date}|${job.windowId}`]), shuffled: true };
    }).filter(job => includeDisabled || job.available);
  }
  catchUpPlan(now) {
    const config=this.store.data.config,date=shanghaiDate(now),key=JSON.stringify([date,config.windows,config.dateWindows,config.equipments,config.exclusions,this.store.accounts(),this.store.data.assignmentRevision]);
    if(!this.catchUpCache||this.catchUpCache.key!==key||now-this.catchUpCache.at>=5000||now<this.catchUpCache.at)this.catchUpCache={key,at:now,jobs:this.plan(8,false,addDays(date,-7))};
    return this.catchUpCache.jobs.filter(j=>j.releaseAt<=now&&Date.parse(`${j.date}T${j.start}:00+08:00`)>now);
  }
  start() {
    this.stopping = false;
    this.timer = setInterval(() => { this.tick().catch(() => {}); }, 200);
    return this.tick();
  }
  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = null;
    for (const timer of this.releaseTimers.values()) clearTimeout(timer); this.releaseTimers.clear();
    await Promise.allSettled([...this.busy.values()]);
    await this.worker.close();
  }
  queueAccountChanges(now) {
    const records = Object.values(this.store.data.jobs);
    const slotCounts = new Map();
    for (const job of records) {
      const key = slotKey(job);
      slotCounts.set(key, (slotCounts.get(key) || 0) + 1);
    }
    for (const job of records) {
      const usageAt = Date.parse(`${job.date}T${job.start}:00+08:00`);
      if (!(job.releaseAt <= now && now < usageAt) || slotCounts.get(slotKey(job)) !== 1 ||
          this.busy.has(job.id) || this.prepared.has(job.id) || this.externalJobBusy?.(job.id) ||
          ['checking', 'saving'].includes(job.manualRebooking?.state) || job.reservationId) continue;
      const withdrawn = job.status === 'skipped' && job.recovery?.origin === 'account-change';
      if (!withdrawn && !['failed', 'missed', 'queued', 'retrying'].includes(job.status)) continue;
      if ((saveAttempted(job) || job.manualRebooking?.submittedAt != null) && job.review?.outcome !== 'not_booked') continue;
      const assignment = this.store.replacementAssignment(job);
      if (!assignment) continue;
      this.snapshots.delete(job.id);
      clearTimeout(this.releaseTimers.get(job.id));
      this.releaseTimers.delete(job.id);
      const { account, revision } = assignment;
      const equipment = equipmentList(this.store.data.config).find(e => e.equipmentId === (job.equipment?.equipmentId || 37));
      const accountLabel = account.owner || account.username;
      const previous = {
        accountId: job.accountId, accountLabel: job.accountLabel, status: job.status,
        message: job.message, originalFailureMessage: job.originalFailureMessage, updatedAt: job.updatedAt, savingAt: job.savingAt,
        review: job.review, recovery: job.recovery, diagnosticId: job.diagnosticId, timeline: job.timeline,
      };
      const time = new Date(now).toISOString();
      this.store.job(job, {
        accountId: account.id, accountUsername: account.username, accountLabel, accountOwner: account.owner || '',
        equipment, equipmentOrder: equipment.order, accountAssignmentRevision: revision, reassignedAt: now,
        status: 'queued', prepareAttempts: 0, retryCount: 0, retryAt: null, retryLimit: undefined, retryPhase: undefined,
        savingAt: null, delayMs: null, review: undefined, readOnlyReview: undefined, recheckedAt: undefined,
        originalFailureMessage: undefined,
        prewarmIssue: null, diagnosticId: undefined, manualRebooking: undefined,
        manualRebookingHistory: [...(job.manualRebookingHistory || []), ...(job.manualRebooking ? [job.manualRebooking] : [])].slice(-30),
        previousAccountAttempts: [...(job.previousAccountAttempts || []), previous].slice(-30),
        timeline: [{ step: 'account_reassigned', at: now, time, elapsedMs: 0, detail: `${job.accountLabel || '原账号'} → ${accountLabel}` }],
        recovery: { state: 'waiting', phase: 'account-change', origin: 'account-change', nextAt: now, attempts: 0 },
        message: '账号分配已更新，等待用新账号核对时段并重新预约',
      });
    }
  }
  async tick() {
    const config = this.store.data.config;
    if (this.stopping || !config.enabled) return;
    const now = this.clock();
    this.queueAccountChanges(now);
    const normal=this.plan(2),late=config.catchUpEnabled===false?[]:this.catchUpPlan(now);
    const pending = new Map([...normal,...late].map(j => [j.id, j]));
    for (const [id, snapshot] of this.snapshots) pending.set(id, snapshot);
    const records = Object.values(this.store.data.jobs).sort((a, b) => a.releaseAt - b.releaseAt || a.equipmentOrder - b.equipmentOrder);
    for (const record of records) {
      if (record.recovery?.state === 'waiting' || (record.status === PREWARM_WAIT && !pending.has(record.id))) {
        pending.set(record.id, { ...record });
      }
    }
    this.beforeJobs?.(now,[...pending.values()],this.store.data.jobs);
    const startedSlots = new Map(Object.values(this.store.data.jobs).map(j => [slotKey(j), j.id]));
    for (let job of pending.values()) {
      const slotId = startedSlots.get(slotKey(job));
      const occupied = slotId && slotId !== job.id;
      if (occupied && !this.snapshots.has(job.id)) continue;
      const record = this.store.data.jobs[job.id];
      if (record?.status === PREWARM_WAIT) {
        if (this.busy.has(job.id)) continue;
        if (this.snapshots.has(job.id) && !this.assignmentMatches(job)) {
          this.launch(job, () => this.discardPreparation(job));
        } else if (now >= record.releaseAt) {
          this.finishPreparationFailure(record, record.prewarmIssue || { message: record.message });
          this.snapshots.delete(job.id);
        }
        continue;
      }
      if(config.catchUpEnabled===false&&record?.recovery?.origin==='catch-up'&&['waiting','running'].includes(record.recovery.state)){
        if(this.busy.has(job.id))continue;
        const wasPrepared=this.prepared.has(job.id);this.prepared.delete(job.id);this.snapshots.delete(job.id);
        this.store.job(job,{status:'skipped',recovery:{...record.recovery,state:'stopped',stopReason:'disabled'},message:'自动补尝试已关闭'});
        if(wasPrepared)this.launch(job,()=>this.worker.releaseSession?.(job.accountId,job.id));
        continue;
      }
      if(config.catchUpEnabled===false&&record?.recovery?.origin==='catch-up'&&record.recovery.stopReason==='disabled')continue;
      const overdue=job.releaseAt<=now&&(job.releaseAt<config.enabledAt||now>job.releaseAt+(job.runtime?.config||config).graceSeconds*1000);
      if(config.catchUpEnabled!==false&&overdue&&Date.parse(`${job.date}T${job.start}:00+08:00`)>now&&!this.busy.has(job.id)&&!record?.recovery?.state?.match(/^(waiting|running)$/)&&(!record||['queued','missed','retrying','ready'].includes(record.status)||(record.status==='skipped'&&record.recovery?.origin==='catch-up'&&record.recovery.stopReason==='disabled'))) {
        if(saveAttempted(record)){this.store.job(job,{status:'needs_review',message:'已有保存记录，正在核对预约结果'});continue;}
        if(record?.status==='retrying'&&now<record.retryAt)continue;
        const higher=normal.some(other=>other.id!==job.id&&other.accountId===job.accountId&&other.releaseAt>=now-60000&&other.releaseAt<=now+config.prewarmSeconds*1000+300000&&!TERMINAL.has(this.store.data.jobs[other.id]?.status)&&(other.releaseAt>job.releaseAt||(other.releaseAt===job.releaseAt&&other.equipmentOrder<job.equipmentOrder)));
        if(higher||[...this.activeAccounts.values()].includes(job.accountId)||this.externalBusy?.(job.accountId))continue;
        if(this.snapshots.has(job.id)&&!this.assignmentMatches(job)){this.launch(job,()=>this.discardPreparation(job));continue;}
        const wasPrepared=this.prepared.has(job.id);this.prepared.delete(job.id);this.snapshots.delete(job.id);
        job={...job,recovery:{state:'running',phase:'catch-up',origin:'catch-up',attempts:1}};
        this.store.job(job,{...job,status:'queued',recovery:job.recovery,retryAt:null,retryCount:0,message:'开放时间已过，正在核对网站并处理原计划'});
        if(wasPrepared){this.launch(job,async()=>{await this.worker.releaseSession?.(job.accountId,job.id);await this.prepare(job);});continue;}
      }
      if (record?.recovery?.state === 'waiting') {
        if (this.busy.has(job.id)) continue;
        const startsAt=Date.parse(`${job.date}T${job.start}:00+08:00`);
        const account=this.store.data.accounts.find(a=>a.id===job.accountId&&a.enabled);
        const equipment=(config.equipments||[config.equipment]).find(e=>e.equipmentId===(job.equipment?.equipmentId||37)&&e.enabled!==false);
        const stillAssigned=equipmentJobAllowed(config,job)&&this.store.assignment(job.date)[job.windowId]===job.accountId&&
          !(config.exclusions||[]).some(e=>e.date===job.date&&e.windowIds.includes(job.windowId));
        if (now >= startsAt || !account || !equipment || !stillAssigned || saveAttempted(record)) {
          const status = saveAttempted(record) ? 'needs_review' : record.status === 'queued' ? (now >= startsAt ? 'missed' : 'skipped') : record.status;
          this.store.job(job,{status,recovery:{...record.recovery,state:'stopped'},message:now>=startsAt?'已到使用时段，停止重试':!stillAssigned||!account||!equipment?'计划配置已修改，停止本次重试':'已进入保存阶段，转入预约结果核对'});
          continue;
        }
        if (record.recovery.nextAt > now || job.releaseAt > now || [...this.activeAccounts.values()].includes(job.accountId) ||
            this.externalBusy?.(job.accountId) || this.externalJobBusy?.(job.id)) continue;
        const otherDue=[...pending.values()].some(other=>{
          const otherRecord=this.store.data.jobs[other.id];
          return other.id!==job.id&&other.accountId===job.accountId&&other.releaseAt>=now-config.graceSeconds*1000&&
            other.releaseAt<=now+config.prewarmSeconds*1000&&otherRecord?.recovery?.state!=='waiting'&&!TERMINAL.has(otherRecord?.status);
        });
        if(otherDue)continue;
        this.snapshots.delete(job.id);
        job={...job,recovery:{...record.recovery,state:'running',attempts:(record.recovery.attempts||0)+1}};
        const message = job.recovery.origin === 'account-change'
          ? '正在用新分配的账号登录，核对原设备和时段'
          : '网站恢复重试：重新登录，核对原计划后预约原时段';
        this.store.job(job,{status:'queued',recovery:job.recovery,retryAt:null,message});
      }
      const recovering=this.store.data.jobs[job.id]?.recovery?.state==='running';
      if (TERMINAL.has(record?.status) && !recovering) { this.snapshots.delete(job.id); continue; }
      if (this.busy.has(job.id)) continue;
      if (this.snapshots.has(job.id) && !this.assignmentMatches(job)) {
        this.launch(job, () => this.discardPreparation(job));
        continue;
      }
      // A replaced task releases its account's browser before another slot uses it.
      if ([...this.activeAccounts].some(([id, accountId]) => id !== job.id && accountId === job.accountId)) continue;
      if (this.externalBusy?.(job.accountId)) continue;
      if (!recovering && job.releaseAt < config.enabledAt) {
        if (record) this.store.job(job, { status: 'missed', message: '上次任务已过期，重新启动后不补约' });
        continue;
      }
      if (record?.status === 'retrying' && now < record.retryAt) continue;
      if (now > this.deadline(job)) {
        this.prepared.delete(job.id);
        this.store.job(job, { status: 'missed', recovery:this.finishedRecovery(job,'stopped'), message: '已超过开放后的执行窗口，未补约' });
        this.launch(job, async () => { await this.worker.releaseSession?.(job.accountId, job.id); });
        continue;
      }
      if (record?.status === 'ready' && this.prepared.has(job.id) && now >= job.releaseAt) {
        if ([...pending.values()].some(other => other.id !== job.id && other.accountId === job.accountId && other.releaseAt === job.releaseAt && other.equipmentOrder < job.equipmentOrder && !TERMINAL.has(this.store.data.jobs[other.id]?.status))) continue;
        clearTimeout(this.releaseTimers.get(job.id)); this.releaseTimers.delete(job.id);
        this.launch(job, () => this.commit(job));
      } else if (now >= job.releaseAt - config.prewarmSeconds * 1000 && !this.prepared.has(job.id)) {
        this.launch(job, () => this.prepare(job));
      }
    }
  }
  launch(job, action) {
    this.activeAccounts.set(job.id, job.accountId);
    const promise = Promise.resolve().then(action).finally(() => { this.busy.delete(job.id); this.activeAccounts.delete(job.id); });
    this.busy.set(job.id, promise);
  }
  snapshot(job) {
    if (this.snapshots.has(job.id)) return this.snapshots.get(job.id);
    const task = { ...job };
    task.accountUsername ||= this.store.data.accounts.find(a=>a.id===job.accountId)?.username;
    task.accountAssignmentRevision ??= this.store.assignmentRevisionFor(job.date, job.windowId);
    const account = this.store.data.accounts.find(a => a.id === job.accountId);
    if (!account) throw new Error('账号不存在');
    Object.defineProperty(task, 'runtime', { value: { config: structuredClone(this.store.data.config), account: structuredClone(account), manualRevision: this.store.data.dailyAssignments[job.date]?.manualRevision || 0 } });
    Object.defineProperty(task, 'onStep', { value: recorder(this.store, task, this.clock) });
    this.snapshots.set(task.id, task);
    return task;
  }
  assignmentMatches(job) {
    const { config, accounts } = this.store.data;
    if (job.recovery?.origin === 'account-change') {
      const account = accounts.find(a => a.id === job.accountId);
      return Boolean(account?.enabled && account.revision === job.runtime?.account.revision &&
        equipmentJobAllowed(config, job) && this.store.assignment(job.date)[job.windowId] === job.accountId &&
        !config.exclusions.some(e => e.date === job.date && e.windowIds.includes(job.windowId)));
    }
    const currentDevice=equipmentList(config).find(e=>e.equipmentId===(job.equipment?.equipmentId||37));
    if((currentDevice?.bookingSchedule||job.equipment?.bookingSchedule)&&!require('./equipment.cjs').equipmentJobAllowed(this.store.data.config,job))return false;
    const plan = this.store.data.dailyAssignments[job.date];
    if (!job.runtime || (plan?.manualRevision || 0) === job.runtime.manualRevision) return true;
    return Boolean(require('./equipment.cjs').equipmentJobAllowed(this.store.data.config,job) && this.store.assignment(job.date)[job.windowId] === job.accountId);
  }
  async discardPreparation(job) {
    this.prepared.delete(job.id);
    clearTimeout(this.releaseTimers.get(job.id)); this.releaseTimers.delete(job.id);
    // Keep the snapshot until closing finishes so another slot cannot reuse this session.
    await this.worker.releaseSession?.(job.accountId, job.id);
    this.snapshots.delete(job.id);
    const record = this.store.data.jobs[job.id];
    if (record && !TERMINAL.has(record.status) && record.status !== 'saving') {
      const replaced = record.recovery?.origin === 'account-change';
      this.store.job(job, {
        status: replaced ? 'skipped' : 'queued',
        ...(replaced ? { recovery: this.finishedRecovery(job, 'stopped') } : {}),
        retryAt: null, prewarmIssue: null, message: '分配已修改，已撤下尚未保存的准备任务',
      });
    }
  }
  async prepare(job) {
    job = this.snapshot(job);
    const locks = this.store.lockedAssignments(job.date);
    const otherWindow = assignmentWindows(this.store.data.config, job.date).some(window =>
      window.enabled && window.id !== job.windowId && locks[window.id] === job.accountId);
    const manualChoice = this.store.data.dailyAssignments[job.date]?.mode === 'manual' &&
      this.store.assignment(job.date)[job.windowId] === job.accountId;
    if (otherWindow && !manualChoice) {
      this.recordPreparationFailure(job, new Error('该账号当天已锁定另一个两小时窗口，未跨窗口加约'));
      return;
    }
    this.store.data.bindings[`${job.date}|${job.windowId}`] = locks[job.windowId] || job.accountId;
    const attempts = (this.store.data.jobs[job.id]?.prepareAttempts || 0) + 1;
    this.store.job(job, { ...job, status: 'preparing', prewarmIssue: null, prepareAttempts: attempts, message: `正在登录并定位预约页面（第${attempts}次准备）` });
    try {
      job.onStep?.('prepare_start', '准备任务：配置与账号已固定');
      const result = await this.worker.prepare(job);
      if (!this.assignmentMatches(job)) { await this.discardPreparation(job); return; }
      if(this.store.data.config.catchUpEnabled===false&&this.store.data.jobs[job.id]?.recovery?.origin==='catch-up'){this.store.job(job,{status:'skipped',recovery:{...this.store.data.jobs[job.id].recovery,state:'stopped',stopReason:'disabled'},message:'自动补尝试已关闭'});await this.worker.releaseSession?.(job.accountId,job.id);return;}
      if (result.alreadyExists) {
        this.store.job(job, { status: 'already_exists', recovery:this.finishedRecovery(job), reservationId: result.reservationId, message: '网站已有相同预约，未重复提交' });
      } else if (!this.store.data.config.enabled) {
        this.store.job(job, { status: 'queued', recovery:this.pausedRecovery(job), message: '调度已暂停，未提交' });
        await this.worker.releaseSession?.(job.accountId, job.id);
      } else {
        // Preparation started inside its normal window, but a slow site may only
        // become ready later. The original slot still has to be in the future.
        if(this.clock()>this.deadline(job)&&!saveAttempted(this.store.data.jobs[job.id])&&this.clock()<Date.parse(`${job.date}T${job.start}:00+08:00`))this.store.job(job,{recovery:{state:'running',attempts:1,phase:'late-preparation'},message:'页面已恢复，核对原计划后预约原时段'});
        this.prepared.set(job.id, true);
        if (this.timer && !this.releaseTimers.has(job.id)) {
          const arm=()=>{const timer=setTimeout(()=>{this.releaseTimers.delete(job.id);if(!this.store.data.config.enabled||!this.prepared.has(job.id))return;if(this.clock()<job.releaseAt){arm();return;}this.tick().catch(()=>{});},Math.min(30000,Math.max(1,Math.ceil(job.releaseAt-this.clock()))));timer.unref?.();this.releaseTimers.set(job.id,timer);};arm();
        }
        job.onStep?.('ready', '已就绪，等待开放');
        this.store.job(job, { status: 'ready', message: '已登录并预选目标时间，等待开放后打开表单、核对并提交' });
      }
    } catch (error) {
      if (!this.assignmentMatches(job)) { await this.discardPreparation(job); return; }
      if(this.store.data.config.catchUpEnabled===false&&this.store.data.jobs[job.id]?.recovery?.origin==='catch-up'){this.store.job(job,{status:'skipped',recovery:{...this.store.data.jobs[job.id].recovery,state:'stopped',stopReason:'disabled'},message:'自动补尝试已关闭'});await this.worker.releaseSession?.(job.accountId,job.id);return;}
      if (!this.store.data.config.enabled) { this.store.job(job, { status: 'queued', recovery:this.pausedRecovery(job), diagnosticId: error.diagnosticId, message: '调度已暂停，未提交' }); return; }
      if (error.code !== 'OWNERSHIP_UNCERTAIN' && this.retry(job, error, 'prepare')) return;
      this.recordPreparationFailure(job, error);
    }
  }
  recordPreparationFailure(job, error) {
    const at = this.clock();
    const issue = { at, code: error.code, message: safeError(error), diagnosticId: error.diagnosticId };
    if (at >= job.releaseAt) {
      this.finishPreparationFailure(job, issue);
      return;
    }
    job.onStep?.('prewarm_incomplete', issue.message);
    this.store.job(job, {
      status: PREWARM_WAIT, prewarmIssue: issue, retryAt: null, diagnosticId: issue.diagnosticId,
      message: `预热未完成，等待预约开放。尚未提交预约。${issue.message}`,
    });
  }
  finishPreparationFailure(job, issue) {
    if (issue.code === 'OWNERSHIP_UNCERTAIN') {
      this.store.job(job, {
        status: 'needs_review', prewarmIssue: null, recovery: this.finishedRecovery(job, 'stopped'),
        diagnosticId: issue.diagnosticId, message: issue.message,
      });
      return;
    }
    if (this.deferRecovery(job, issue, 'prepare', issue.at)) return;
    this.store.job(job, {
      status: 'failed', prewarmIssue: null, recovery: this.finishedRecovery(job, 'stopped'),
      diagnosticId: issue.diagnosticId, message: `预约准备未完成，未提交预约。${issue.message}`,
    });
    this.store.event('error', `${job.date} ${job.start} · ${job.accountLabel} · 预约准备未完成，请查看执行记录`);
  }
  async commit(job) {
    if (this.clock() < job.releaseAt) return;
    let openingRetry = false;
    const usageAt = Date.parse(`${job.date}T${job.start}:00+08:00`);
    const deadline = () => openingRetry ? usageAt : this.deadline(job);
    try {
      if (this.stopping || !this.store.data.config.enabled) return;
      if (!this.assignmentMatches(job)) { await this.discardPreparation(job); return; }
      if (this.clock() > this.deadline(job)) {
        this.store.job(job, { status: 'missed', recovery:this.finishedRecovery(job,'stopped'), message: '准备耗时过长，未补约' });
        return;
      }
      job.onStep?.('release_reached', '已到计划开放时刻，开始预约');
      const checkTask = () => {
        if (this.stopping || !this.store.data.config.enabled) throw new Error('调度已暂停或退出，保存未执行');
        if(this.store.data.config.catchUpEnabled===false&&this.store.data.jobs[job.id]?.recovery?.origin==='catch-up'){const error=new Error('自动补尝试已关闭');error.code='CATCH_UP_DISABLED';throw error;}
        if (!this.assignmentMatches(job)) { const error = new Error('手动分配已修改，旧任务未保存'); error.code = 'ASSIGNMENT_CHANGED'; throw error; }
        if (openingRetry && job.runtime?.account) {
          const original = job.runtime.account;
          const account = this.store.data.accounts.find(item=>item.id===original.id);
          if (!account?.enabled || account.revision!==original.revision || account.username!==original.username) {
            throw new Error('原账号配置已变化，停止预约重试');
          }
        }
        const savingAt = this.clock();
        if (savingAt < job.releaseAt) throw Object.assign(new Error('尚未到开放时刻'), { code: 'BOOKING_NOT_OPEN' });
        if (savingAt >= deadline() || savingAt >= usageAt) throw new Error('已超过执行窗口');
        return savingAt;
      };
      const result = await this.worker.commit(job, () => {
        const savingAt = checkTask();
        this.store.job(job, { status: 'saving', savingAt, delayMs: savingAt - job.releaseAt, ...(openingRetry?{readOnlyReview:true}:{}), message: '正在提交预约' });
      }, {
        beforeAction:checkTask, deadline,
        onOpeningRetry:()=>{openingRetry=true;},
        onSaveRejected:error=>{
          job.onStep?.('scheduled_save_rejected','已确认网站拒绝保存，且没有新增记录');
          this.store.job(job,{status:'ready',savingAt:null,delayMs:null,message:error.message});
        },
      });
      const status = result.status === 'already_exists' ? 'already_exists' : 'success';
      const confirmedAt = result.confirmedAt || (result.verifiedAt ? Date.parse(result.verifiedAt) : this.clock());
      job.onStep?.('result_confirmed', status === 'success' ? '读回网站记录并核实成功' : '网站已有相同预约');
      const savingAt = this.store.data.jobs[job.id]?.savingAt;
      this.store.job(job, { status, recovery:this.finishedRecovery(job), confirmedAt, verifiedAt: new Date(confirmedAt).toISOString(), confirmationDelayMs: confirmedAt - job.releaseAt, submissionToConfirmationMs: savingAt ? confirmedAt - savingAt : null, reservationId: result.reservationId, message: status === 'success' ? '网站已确认预约成功' : '网站已有相同预约，未重复提交' });
      this.store.event('result', `${job.date} ${job.start}–${job.end} · ${job.accountLabel} · ${status === 'success' ? '预约成功' : '已存在'}`);
    } catch (error) {
      const uncertain = this.store.data.jobs[job.id]?.status === 'saving';
      if (!uncertain && error.code === 'BOOKING_NOT_OPEN') {
        this.store.job(job, { status: 'queued', message: '预约尚未开放，等待按计划执行' });
        return;
      }
      if(!uncertain&&error.code==='CATCH_UP_DISABLED'){this.store.job(job,{status:'skipped',recovery:{...this.store.data.jobs[job.id].recovery,state:'stopped',stopReason:'disabled'},message:'自动补尝试已关闭'});return;}
      if (!uncertain && !this.assignmentMatches(job)) { await this.discardPreparation(job); return; }
      if (!uncertain && (this.stopping || !this.store.data.config.enabled)) { this.store.job(job, { status: 'queued', recovery:this.pausedRecovery(job), message: '调度已暂停，保存未执行' }); return; }
      if (!uncertain&&error.code==='OWNERSHIP_UNCERTAIN'){this.store.job(job,{status:'needs_review',...(openingRetry?{readOnlyReview:true}:{}),recovery:this.finishedRecovery(job,'stopped'),diagnosticId:error.diagnosticId,message:error.message});return;}
      if (!uncertain && !openingRetry && this.retry(job, error, 'commit')) return;
      if (!uncertain && !openingRetry && !error.saveRejected && this.deferRecovery(job,error,'commit')) return;
      const bookingServerConnectionFailed = error.code === 'BOOKING_SERVER_CONNECTION_FAILED';
      const rebookingEnabled = bookingServerConnectionFailed && this.store.data.config.reviewRebookEnabled !== false;
      const reviewMessage = rebookingEnabled
        ? '保存结果需复核，程序将核对原时段，确认空闲后按设置补约一次。'
        : '保存结果需复核，程序将立即查询并按设置间隔再查一次，不重复提交预约。';
      this.store.job(job, {
        status: uncertain ? 'needs_review' : 'failed',
        ...(uncertain && openingRetry ? { readOnlyReview: !bookingServerConnectionFailed } : {}),
        recovery: this.finishedRecovery(job, 'stopped'),
        diagnosticId: error.diagnosticId,
        message: uncertain ? reviewMessage + safeError(error) : safeError(error),
      });
      this.store.event('error', `${job.date} ${job.start} · ${job.accountLabel} · ${uncertain ? '保存结果待核对' : '预约失败'} · ${safeError(error)}`);
    } finally { this.prepared.delete(job.id); await this.worker.releaseSession?.(job.accountId, job.id); }
  }
  retry(job, error, phase) {
    const record = this.store.data.jobs[job.id];
    if (record?.recovery?.state==='running'&&record.recovery.phase!=='catch-up') return false;
    const count = record?.retryCount || 0;
    const maxRetries = (job.runtime?.config || this.store.data.config).retryPolicy?.taskRetries ?? 2;
    const retryAt = this.clock() + (count ? 5000 : 2000);
    if (error.retryable === false || !retryable(error) || count >= maxRetries || !this.store.data.config.enabled || retryAt > this.deadline(job)) return false;
    this.prepared.delete(job.id);
    const stage = phase === 'prepare' && this.clock() < job.releaseAt ? '预热' : '保存前';
    this.store.job(job, { status: 'retrying', retryAt, retryCount: count + 1, retryLimit: maxRetries, retryPhase: phase, diagnosticId: error.diagnosticId, message: `${stage}遇到短暂错误，等待重试（${count + 1}/${maxRetries}）` });
    this.store.event('retry', `${job.date} ${job.start} · ${job.accountLabel} · ${stage}有限重试${count + 1}/${maxRetries}`);
    return true;
  }
  deadline(job) {
    return this.store.data.jobs[job.id]?.recovery?.state==='running' ? Date.parse(`${job.date}T${job.start}:00+08:00`)-1 : job.releaseAt+(job.runtime?.config||this.store.data.config).graceSeconds*1000;
  }
  pausedRecovery(job) { const value=this.store.data.jobs[job.id]?.recovery;return value?{...value,state:'waiting',nextAt:this.clock()+RECOVERY_INTERVAL}:undefined; }
  finishedRecovery(job,state='completed') { const value=this.store.data.jobs[job.id]?.recovery;return value?{...value,state}:undefined; }
  deferRecovery(job,error,phase,failedAt) {
    const record=this.store.data.jobs[job.id],now=this.clock(),nextAt=Math.max(now,(failedAt??now)+RECOVERY_INTERVAL);
    if(!this.store.data.config.enabled||error.code==='CAPTCHA_RETRIES_EXHAUSTED'||!recoverable(error)||saveAttempted(record)||nextAt>=Date.parse(`${job.date}T${job.start}:00+08:00`))return false;
    const recovery={...record?.recovery,state:'waiting',nextAt,phase,attempts:record?.recovery?.attempts||0};
    this.store.job(job,{status:'failed',prewarmIssue:null,recovery,diagnosticId:error.diagnosticId,message:`网站或登录暂不可用，将按5分钟间隔重试原时段。${safeError(error)}`});
    // An unavailable account is probed once per five minutes, even with several overdue slots.
    for(const other of Object.values(this.store.data.jobs))if(other.id!==job.id&&other.accountId===job.accountId&&other.recovery?.state==='waiting'&&other.recovery.nextAt<nextAt)this.store.job(other,{recovery:{...other.recovery,nextAt}});
    return true;
  }
  async pausePrepared() {
    for (const timer of this.releaseTimers.values()) clearTimeout(timer); this.releaseTimers.clear();
    for (const id of [...this.prepared.keys()]) {
      if (this.busy.has(id)) continue;
      const job = this.store.data.jobs[id];
      this.prepared.delete(id);
      await this.worker.releaseSession?.(job.accountId, job.id);
      this.snapshots.delete(id);
      if (job.status === 'ready') this.store.job(job, { status: 'queued', recovery:this.pausedRecovery(job), message: '调度已暂停，后台页面已关闭' });
    }
    await this.worker.clearIdleSessions?.();
  }
  async idle() { await Promise.allSettled([...this.busy.values()]); }
}
module.exports = { Scheduler, TERMINAL, retryable, recoverable, saveAttempted, RECOVERY_INTERVAL };
