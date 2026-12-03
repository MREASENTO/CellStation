'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const execFile=require('node:util').promisify(require('node:child_process').execFile);
const {AppUpdater,CURRENT_VERSION}=require('./app-updater.cjs');
const RESTART_BUFFER = 4 * 60000;
const FINISHED = new Set(['success','already_exists','failed','needs_review','missed','skipped']);

function canInstallUpdate(manager, now=manager?.clock?.() ?? Date.now()) {
  if (!manager || manager.isStarting?.() || manager.hasPendingLocalWork?.() ||
      manager.autoActivation?.imminent(RESTART_BUFFER) || manager.scheduler.busy.size || manager.scheduler.prepared.size ||
      manager.operations.checkPromise || manager.operations.retentionPromise ||
      manager.reviews?.active || manager.siteAppointments?.active || manager.wechat?.busy) return false;
  const {config, jobs={}} = manager.store.data;
  if (!config.enabled) return true;
  const before = now + RESTART_BUFFER;
  const prewarm = (config.prewarmSeconds ?? 90) * 1000;
  const grace = (config.graceSeconds ?? 60) * 1000;
  if (manager.scheduler.plan(2).some(job => job.releaseAt + grace >= now &&
      job.releaseAt - prewarm <= before && !FINISHED.has(jobs[job.id]?.status))) return false;
  return !Object.values(jobs).some(job => {
    if (job.status==='needs_review' && job.review?.state==='waiting') return job.review.nextAt<=before;
    if (job.status==='prewarm_wait') return job.releaseAt<=before;
    const useAt = Date.parse(job.date+'T'+job.start+':00+08:00');
    if (useAt<=now) return false;
    if (job.recovery?.state==='waiting') return job.recovery.nextAt<=before;
    return job.status==='retrying' && job.retryAt<=before &&
      (config.catchUpEnabled!==false || job.releaseAt + grace >= now);
  });
}

class DesktopUpdates extends AppUpdater{
  constructor({app,dataRoot,getManager,quit,progress,isBackground=()=>false}){
    let staged;
    super({dataRoot,installRoot:path.dirname(process.execPath),config:require('./release-config.json'),progress,
      canInstall:()=>canInstallUpdate(getManager()),onInstall:async(file,release,canProceed)=>{
      if(!app.isPackaged)throw new Error('开发环境不执行程序替换');
      const install=path.dirname(process.execPath);
      if(path.resolve(dataRoot)!==path.join(install,'data'))throw new Error('自定义数据位置请手动更新');
      if (!staged || staged.file!==file || staged.sha256!==release.sha256) {
        const nonce=crypto.randomUUID(),transaction=path.join(dataRoot,'updates','tx-'+nonce),runner=path.join(transaction,'runner');
        fs.mkdirSync(runner,{recursive:true});
        const pythonRoot=path.dirname(process.env.CELLSTATION_PYTHON);
        for (const entry of fs.readdirSync(pythonRoot,{withFileTypes:true})) {
          if (entry.isFile()) fs.copyFileSync(path.join(pythonRoot,entry.name),path.join(runner,entry.name));
        }
        fs.writeFileSync(path.join(runner,'python313._pth'),'python313.zip\n.\n');
        fs.copyFileSync(path.join(__dirname,'update-helper.py'),path.join(runner,'update-helper.py'));
        const validation = release.kind==='app' ?
          ['--validate-app',file,release.version,release.gitRuntimeId,release.gitManifestSha256,install] :
          ['--validate',file,release.version];
        await execFile(path.join(runner,'python.exe'),['-B',path.join(runner,'update-helper.py'),...validation],{windowsHide:true,timeout:60000});
        staged={file, sha256:release.sha256, nonce, transaction, runner};
      }
      const {nonce, transaction, runner} = staged;
      const config=path.join(transaction,'transaction.json');fs.writeFileSync(config,JSON.stringify({install,data:dataRoot,archive:file,sha256:release.sha256,version:release.version,nonce,pid:process.pid,background:isBackground(),kind:release.kind||'full',runtimeId:release.gitRuntimeId,manifestSha256:release.gitManifestSha256}));
      return quit(() => {
        // Config autosave can take time. Check again in the same turn that stops scheduling.
        if (!canProceed()) return false;
        const resume = path.join(dataRoot,'updates/resume.json');
        fs.writeFileSync(resume,JSON.stringify({enabled:getManager().store.data.config.enabled}));
        const child=spawn(path.join(runner,'python.exe'),['-B',path.join(runner,'update-helper.py'),config],{detached:true,windowsHide:true,stdio:'ignore'});
        child.once('error', error => console.error('UPDATE_HELPER_START_ERROR', error.message));
        if (!child.pid) {
          fs.unlinkSync(resume);
          throw new Error('无法启动更新辅助程序');
        }
        child.unref();
        return true;
      });
    }});
    this.dataRoot=dataRoot;
  }
  markHealthy(){const nonce=process.env.CELLSTATION_UPDATE_NONCE;if(nonce&&/^[0-9a-f-]{36}$/.test(nonce))fs.writeFileSync(path.join(this.root,'health.json'),JSON.stringify({nonce,version:CURRENT_VERSION}));}
  consumeResume(){const file=path.join(this.root,'resume.json');if(!fs.existsSync(file))return false;const data=JSON.parse(fs.readFileSync(file));fs.unlinkSync(file);return data.enabled===true;}
}
module.exports={DesktopUpdates,canInstallUpdate};
