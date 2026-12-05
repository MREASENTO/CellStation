'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { reviewNotice } = require('./wechat-notifications.cjs');
const { safeError } = require('./support-files.cjs');
const FAILURE = new Set(['failed', 'needs_review', 'missed']);
function reason(job) {
  const message = safeError((job.status === 'needs_review' ? job.review?.message || job.message : job.message) || '');
  if (/\p{Script=Han}/u.test(message)) return message.slice(0, 120);
  if (job.status === 'needs_review') return '保存结果待确认，程序将按复核流程查询。';
  if (job.status === 'missed') return '已超过执行时间。';
  if (/timeout|network|ERR_|ECONN|ETIMEDOUT/i.test(message)) return '网络或网站响应异常。';
  return '请查看执行记录。';
}
class DesktopIntegration {
  constructor({ app, dataRoot, sendNotification, show, quit, openDirectory, openExternal, chooseBackupPath, revealBackup, startupName = 'CellStation', executablePath = process.execPath, clock = Date.now, batchMs = 1200 }) {
    this.app = app; this.sendNotification = sendNotification; this.show = show; this.quit = quit;
    this.dataRoot = dataRoot; this.openDirectory = openDirectory;
    this.openExternal = openExternal; this.chooseBackupPath = chooseBackupPath; this.revealBackup = revealBackup;
    this.startupName = startupName; this.executablePath = executablePath; this.clock = clock; this.batchMs = batchMs;
    this.startupError = ''; this.startupRepaired = false;
    this.file = path.join(dataRoot, 'desktop-settings.json');
    this.settings = { theme: 'system', failureNotifications: true, resumeSchedule: true, startBookingOnLaunch:false, lastSchedulerEnabled: false, notifiedJobs: {}, ...(fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {}) };
    if(typeof this.settings.startBookingOnLaunch!=='boolean')throw new Error('程序启动后自动预约设置无效');
    this.pending = []; this.timer = null;
    this.reconcileStartup();
    this.persist();
  }
  persist() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = this.file + `.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.settings, null, 2));
    fs.renameSync(temporary, this.file);
  }
  loginOptions(executable = this.executablePath) { return { path: executable, args: ['--autostart'] }; }
  readStartup(executable = this.executablePath) {
    const login = this.app.getLoginItemSettings(this.loginOptions(executable));
    const item = login.launchItems?.find(item => item.name === this.startupName && (!item.scope || item.scope === 'user'));
    // openAtLogin checks the complete command; launchItems alone ignores arguments.
    const registered = Boolean(item) || (!Array.isArray(login.launchItems) && Boolean(login.openAtLogin));
    const approved = item ? item.enabled === true : login.executableWillLaunchAtLogin !== false;
    return { registered, blocked: registered && !approved, exact: registered && login.openAtLogin === true };
  }
  reconcileStartup() {
    try {
      const current = this.readStartup();
      const oldPath = this.settings.startupExecutable;
      const previous = typeof oldPath === 'string' && oldPath !== this.executablePath ? this.readStartup(oldPath) : null;
      if (typeof this.settings.autoStartEnabled !== 'boolean') this.settings.autoStartEnabled = current.registered || Boolean(previous?.registered);
      if (this.settings.autoStartEnabled && !current.blocked && !previous?.blocked && !current.exact) {
        this.writeStartup(true); this.startupRepaired = true;
      }
      if (current.registered || this.startupRepaired) this.settings.startupExecutable = this.executablePath;
    } catch (error) { this.startupError = error.message; }
  }
  writeStartup(enabled) {
    this.app.setLoginItemSettings({ ...this.loginOptions(), name: this.startupName, openAtLogin: enabled, enabled });
    const actual = this.readStartup();
    if (enabled && (!actual.exact || actual.blocked)) throw new Error('Windows启动项未通过校验，请点击“重新注册启动项”或检查任务管理器的启动应用');
    if (!enabled && actual.registered) throw new Error('Windows启动项未关闭，请检查任务管理器的启动应用');
    this.settings.startupExecutable = this.executablePath;
  }
  status() {
    let current;
    try { current = this.readStartup(); } catch (error) { current = { registered: false, blocked: false, exact: false }; this.startupError = error.message; }
    const requested = this.settings.autoStartEnabled === true;
    if (requested && !current.registered && this.settings.startupExecutable && this.settings.startupExecutable !== this.executablePath) {
      try { if (this.readStartup(this.settings.startupExecutable).blocked) current.blocked = true; } catch (error) { this.startupError = error.message; }
    }
    const state = this.startupError ? 'error' : current.blocked ? 'blocked' : current.exact ? 'enabled' : current.registered ? 'mismatch' : requested ? 'missing' : 'off';
    const messages = { error: '启动项检查失败，请重新注册启动项', blocked: 'Windows已禁用启动项，点击重新注册可启用', enabled: '已验证 · 登录当前Windows用户后在托盘后台启动', mismatch: '启动参数不匹配，请重新注册启动项', missing: '已开启，但Windows启动项缺失，请重新注册', off: '已关闭' };
    return { theme: this.settings.theme, autoStart: current.exact && !current.blocked, autoStartEnabled: requested, startupState: state, startupMessage: messages[state], startupExecutable: this.executablePath, startupRepaired: this.startupRepaired, startupRegistered: current.registered, startupBlocked: current.blocked, failureNotifications: this.settings.failureNotifications, resumeSchedule: this.settings.resumeSchedule,startBookingOnLaunch:this.settings.startBookingOnLaunch===true, lastSchedulerEnabled: this.settings.lastSchedulerEnabled };
  }
  update(input) {
    const allowed = new Set(['autoStart', 'failureNotifications', 'resumeSchedule', 'startBookingOnLaunch', 'theme']);
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !allowed.has(key) || (key === 'theme' ? !['light', 'dark', 'system'].includes(input[key]) : typeof input[key] !== 'boolean'))) throw new Error('桌面设置无效');
    if ('autoStart' in input) {
      this.settings.autoStartEnabled = input.autoStart;
      this.persist();
      try { this.writeStartup(input.autoStart); this.startupError = ''; }
      catch (error) { this.startupError = error.message; throw error; }
    }
    for (const key of ['failureNotifications', 'resumeSchedule', 'startBookingOnLaunch', 'theme']) if (key in input) this.settings[key] = input[key];
    if (!this.settings.failureNotifications) { clearTimeout(this.timer); this.timer = null; this.pending = []; }
    this.persist();
    const status = this.status();
    this.onSettingsChanged?.(status);
    return status;
  }
  schedulerIntent(enabled) { this.settings.lastSchedulerEnabled = Boolean(enabled); this.persist(); }
  shouldResume(autoStarted) { return Boolean(this.settings.startBookingOnLaunch||autoStarted && this.settings.resumeSchedule && this.settings.lastSchedulerEnabled); }
  notify(job) {
    if (!FAILURE.has(job.status)) return;
    const notice=reviewNotice(job);if(!notice)return;
    const key = notice.key;
    if (key in this.settings.notifiedJobs) return;
    this.settings.notifiedJobs[key] = this.clock();
    this.settings.notifiedJobs = Object.fromEntries(Object.entries(this.settings.notifiedJobs).slice(-500));
    this.persist();
    if (!this.settings.failureNotifications) return;
    this.pending.push({ date: job.date, start: job.start, end: job.end, equipment:job.equipment?.equipmentName, accountLabel: String(job.accountOwner || job.accountLabel || '未备注使用人').slice(0, 70), status: job.status, kind:notice.kind, title:notice.title, reason: reason(job) });
    if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this.flush(); }, this.batchMs);
  }
  flush() {
    const list = this.pending.splice(0);
    if (!list.length || !this.settings.failureNotifications) return;
    list.sort((a,b)=>Number(b.status==='failed')-Number(a.status==='failed')||Number(b.kind==='manual_required')-Number(a.kind==='manual_required'));
    const first = list[0];
    const labels = { failed:'预约失败', needs_review:'预约结果待核对', missed:'已错过预约' };
    const counts = Object.entries(labels).map(([status, label]) => {
      const count = list.filter(j => j.status === status).length;
      return count ? `${count}项${label}` : '';
    }).filter(Boolean);
    const title = list.length > 1 ? `CellStation · ${list.length}项 · ${counts.join(' · ')}` : first.title || ('CellStation · '+labels[first.status]);
    const content = list.slice(0, 3).map(job => [`${job.date} ${job.start}–${job.end}`,job.equipment,job.accountLabel].filter(Boolean).join(' · ')+'\n'+job.reason).join('\n') + (list.length > 3 ? `\n另有${list.length - 3}项，请查看执行记录。` : '');
    try { this.sendNotification({ title, content: content.slice(0, 240), click: () => this.show('history') }); }
    catch (error) { console.error('WINDOWS_NOTIFICATION_FAILED', error.message); }
  }
  replayUncertain(jobs) {
    for (const job of jobs) if (job.status === 'needs_review' && this.clock() - Date.parse(job.updatedAt) < 86400000) this.notify(job);
  }
  testNotification() {
    this.sendNotification({ title: 'CellStation · 通知测试', content: '这是一条Windows系统提醒。真实预约失败、错过或结果不明确时，将显示日期、时段和账号。未进行预约。', click: () => this.show('history') });
    return { sent: true, message: '已向Windows发送测试提醒；如果没有显示，请检查系统通知和勿扰模式。' };
  }
  requestExit() { this.quit(); }
  systemMessage(title, content) { if (this.settings.failureNotifications) this.sendNotification({ title, content, click: () => this.show('history') }); }
  async openExports(directory) {
    if (path.resolve(directory) !== path.resolve(this.dataRoot, 'exports') || !this.openDirectory) throw new Error('导出目录不可用');
    const error = await this.openDirectory(directory); if (error) throw new Error('无法打开导出目录');
  }
  async openWebsite() { if (!this.openExternal) throw new Error('桌面浏览器入口不可用'); await this.openExternal('https://healthlab.zs-hospital.sh.cn/cf/main/login'); }
  dispose() { clearTimeout(this.timer); this.timer = null; this.pending = []; }
}
module.exports = { DesktopIntegration, reason };
