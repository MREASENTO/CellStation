'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {Readable}=require('node:stream'),{pipeline}=require('node:stream/promises');
const CURRENT_VERSION='3.1.1';
const {eligibleGitUpdate,fetchGitUpdate}=require('./git-updates.cjs');
const canonical=value=>JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])));
const newer=(a,b)=>{if(!/^\d+\.\d+\.\d+$/.test(a)||!/^\d+\.\d+\.\d+$/.test(b))return false;const x=a.split('.').map(Number),y=b.split('.').map(Number);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]>y[i];return false;};
function verifiedRelease(document,config){
  const r=document?.release;
  if(!r||!newer(r.version,'0.0.0')||!/^https:\/\/github\.com\/MREASENTO\/CellStation\/releases\/download\/v\d+\.\d+\.\d+\/CellStation-v\d+\.\d+\.\d+-win64\.zip$/.test(r.url)||!r.url.endsWith(`/CellStation-v${r.version}-win64.zip`)||!r.url.includes(`/v${r.version}/`)||!/^[a-f0-9]{64}$/.test(r.sha256)||!Number.isSafeInteger(r.size)||r.size<=0||r.size>2*1024**3)throw new Error('更新清单格式无效');
  const fields=['gitRevision','gitRef','gitRuntimeId','gitManifestSha256'];
  if(fields.some(k=>r[k]!==undefined)&&(!/^[a-f0-9]{40}$/.test(r.gitRevision||'')||r.gitRef!==`app-v${r.version}`||!fields.slice(2).every(k=>/^[a-f0-9]{64}$/.test(r[k]||''))))throw new Error('Git更新清单格式无效');
  if(!crypto.verify(null,Buffer.from(canonical(r)),config.publicKey,Buffer.from(document.signature||'','base64')))throw new Error('更新签名验证失败');
  return r;
}
const CHECK_INTERVAL = 10 * 60000;
const INSTALL_DELAY = 30 * 60000;
const IDLE_RETRY = 30000;

class AppUpdater {
  constructor({dataRoot, config, version=CURRENT_VERSION, request=fetch, canInstall=()=>true,
    onInstall=async()=>{}, progress=()=>{}, installRoot, gitFetch=fetchGitUpdate, clock=Date.now}) {
    this.root = path.join(dataRoot, 'updates');
    fs.mkdirSync(this.root, {recursive:true});
    this.file = path.join(this.root, 'settings.json');
    Object.assign(this, {config, version, request, canInstall, onInstall, progress, installRoot, gitFetch, clock});
    const saved = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file,'utf8')) : {};
    this.preferences = {auto:saved.auto!==false, mirrors:saved.mirrors||[]};
    const observation = saved.pendingUpdate;
    this.observed = newer(observation?.version||'',version) && Number.isFinite(observation.firstSeenAt) &&
      observation.firstSeenAt>0 && observation.firstSeenAt<=clock() ? observation : null;
    this.state = {status:'idle', message:'尚未检查更新', progress:0};
    this.nextCheckAt = 0;
    this.retryInstallAt = 0;
    this.release = null;
    this.downloaded = null;
    this.requestedVersion = null;
    this.closed = false;
  }

  installAt() {
    return this.preferences.auto && this.release ? this.observed.firstSeenAt + INSTALL_DELAY : null;
  }

  publicState() {
    return {...this.state, version:this.version, ...this.preferences, availableVersion:this.release?.version||null,
      autoInstallAt:this.installAt()};
  }

  setState(patch) {
    if (Object.keys(patch).length===1 && patch.progress===this.state.progress) return;
    Object.assign(this.state, patch);
    this.progress(this.publicState());
  }

  persist(preferences, observation) {
    const temp = this.file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify({...preferences, ...(observation && {pendingUpdate:observation})}));
    fs.renameSync(temp, this.file);
  }

  settings(input) {
    if (typeof input.auto!=='boolean' || !Array.isArray(input.mirrors) || input.mirrors.length>8 ||
        input.mirrors.some(value => {
          try {
            const url = new URL(value);
            return url.protocol!=='https:' || url.username || url.password || value.length>2000;
          } catch { return true; }
        })) throw new Error('更新设置无效，镜像须为HTTPS清单地址');
    const preferences = {auto:input.auto, mirrors:[...new Set(input.mirrors)]};
    this.persist(preferences, this.observed);
    this.preferences = preferences;
    if (!input.auto && this.state.status==='deferred' && !this.requestedVersion) this.deferInstall();
    return this.publicState();
  }

  rememberRelease(release) {
    if (release?.version!==this.observed?.version) {
      this.observed = release ? {version:release.version, firstSeenAt:this.clock()} : null;
      try { this.persist(this.preferences, this.observed); } catch { /* Keep the current session's timer. */ }
      this.requestedVersion = null;
      this.retryInstallAt = 0;
    }
    if (!release || !this.release || canonical(release)!==canonical(this.release)) this.downloaded = null;
    this.release = release;
  }

  async check() {
    if (this.closed || this.installPromise || this.state.status==='installing') return this.publicState();
    if (!this.checkPromise) this.checkPromise = this.readFeed().finally(() => {
      this.checkPromise = null;
      this.nextCheckAt = this.clock() + CHECK_INTERVAL;
    });
    return this.checkPromise;
  }

  async readFeed() {
    this.setState({status:'checking', message:'正在检查签名更新清单…', progress:0});
    let lastError = '更新源暂不可用';
    for (const url of [...this.preferences.mirrors, ...this.config.feeds]) {
      try {
        const response = await this.request(url, {signal:AbortSignal.timeout(4500), headers:{'User-Agent':'CellStation/'+this.version}});
        if (!response.ok) throw new Error('更新源暂不可用');
        if (Number(response.headers?.get?.('content-length')||0)>262144) throw new Error('清单过大');
        const text = await response.text();
        if (Buffer.byteLength(text)>262144) throw new Error('清单过大');
        const release = verifiedRelease(JSON.parse(text), this.config);
        if (this.closed) return this.publicState();
        const available = newer(release.version, this.version);
        this.rememberRelease(available ? release : null);
        this.setState({
          status:available?'available':'up_to_date',
          message:available?'发现新版本 '+release.version:'当前 '+this.version+' 已是最新版本',
          checkedAt:new Date(this.clock()).toISOString(),
        });
        return this.publicState();
      } catch (error) { lastError = /签名/.test(error.message) ? '更新签名验证失败' : '更新源暂不可用'; }
      if (this.closed) return this.publicState();
    }
    this.setState({status:'unavailable', message:lastError+'，稍后自动重试。'});
    return this.publicState();
  }

  async startup() {
    if (this.timer || this.closed || process.env.CELLSTATION_DISABLE_UPDATES==='1') return this.publicState();
    if (process.argv.includes('--skip-update-once')) {
      // Allow recovery after a rollback before attempting another automatic install.
      this.nextCheckAt = this.clock() + CHECK_INTERVAL;
      this.retryInstallAt = this.clock() + INSTALL_DELAY;
    }
    this.timer = setInterval(() => this.poll().catch(()=>{}), IDLE_RETRY);
    this.timer.unref?.();
    return this.poll();
  }

  wantsInstall() {
    const deadline = this.installAt();
    return this.release && (this.requestedVersion===this.release.version || (deadline!==null && this.clock()>=deadline));
  }

  async poll() {
    if (!this.timer || this.closed || this.installPromise || this.state.status==='installing') return this.publicState();
    if (this.clock()>=this.nextCheckAt) await this.check();
    if (!this.closed && this.wantsInstall() && this.clock()>=this.retryInstallAt) return this.install({automatic:true});
    return this.publicState();
  }

  async install({automatic=false}={}) {
    if (this.checkPromise) await this.checkPromise;
    if (this.closed || this.state.status==='installing') return this.publicState();
    if (this.installPromise) return this.installPromise;
    if (!this.release) throw new Error('请先检查并找到新版本');
    if (!automatic) {
      this.requestedVersion = this.release.version;
      this.retryInstallAt = 0;
    }
    if (!this.wantsInstall()) return this.publicState();
    this.installPromise = this.installCurrentRelease().finally(() => { this.installPromise = null; });
    return this.installPromise;
  }

  deferInstall() {
    const deferred = this.wantsInstall();
    this.setState({
      status:deferred?'deferred':'available',
      message:deferred?'临近预约或有操作进行中，等待空闲后更新':'发现新版本 '+this.release.version,
    });
    return this.publicState();
  }

  failInstall(message) {
    this.downloaded = null;
    this.requestedVersion = null;
    this.retryInstallAt = this.clock() + CHECK_INTERVAL;
    this.setState({status:'failed', message});
    return this.publicState();
  }

  async installCurrentRelease() {
    const canProceed = () => !this.closed && this.wantsInstall() && this.canInstall();
    try {
      if (!canProceed()) return this.deferInstall();
      this.downloaded ??= await this.download(this.release, canProceed);
      if (!canProceed()) return this.deferInstall();
      if (!this.downloaded) return this.failInstall('下载或校验未通过，稍后可重试');
      this.setState({status:'installing', message:'正在验证更新包并安排重启…', progress:100});
      const {file, release:artifact} = this.downloaded;
      if (await this.onInstall(file, artifact, canProceed)===false) return this.deferInstall();
    } catch {
      return this.failInstall('更新未完成，稍后可重试');
    }
    return this.publicState();
  }

  async download(release, canProceed) {
    this.setState({status:'downloading', message:'正在下载 '+release.version, progress:0});
    if (eligibleGitUpdate(release,this.installRoot)) {
      try {
        const artifact = await this.gitFetch({release, config:this.config, install:this.installRoot,
          dataRoot:path.dirname(this.root), progress:patch=>this.setState(patch)});
        this.setState({progress:100, applicationPackageBytes:artifact.bytes});
        return artifact;
      } catch { this.setState({message:'增量源暂不可用，回退完整更新包…'}); }
    }
    this.setState({transport:'full', source:null});
    const dir = path.join(this.root, release.version);
    fs.mkdirSync(dir, {recursive:true});
    const file = path.join(dir, 'package.zip'), partial = file+'.download';
    for (const prefix of this.config.downloadPrefixes) {
      if (!canProceed()) return null;
      try {
        const response = await this.request(prefix+release.url, {signal:AbortSignal.timeout(180000),
          headers:{'User-Agent':'CellStation/'+this.version}});
        if (!response.ok || !response.body) throw new Error('下载失败');
        let count = 0;
        const hash = crypto.createHash('sha256'), source = Readable.fromWeb(response.body);
        source.on('data', chunk => {
          count += chunk.length;
          if (count>release.size) { source.destroy(new Error('下载大小超限')); return; }
          hash.update(chunk);
          this.setState({progress:Math.floor(count/release.size*100)});
        });
        await pipeline(source, fs.createWriteStream(partial, {flags:'w'}));
        if (count!==release.size || hash.digest('hex')!==release.sha256) throw new Error('下载校验失败');
        fs.renameSync(partial, file);
        return {file, release};
      } catch { if (fs.existsSync(partial)) fs.unlinkSync(partial); }
    }
    return null;
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = null;
  }
}
module.exports={AppUpdater,CURRENT_VERSION,verifiedRelease,newer,canonical};
