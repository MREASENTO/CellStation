'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppUpdater, canonical } = require('./app-updater.cjs');
const { canInstallUpdate } = require('./desktop-updates.cjs');

const MINUTE = 60000;
const START = Date.parse('2026-12-02T12:00:00+08:00');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cellstation-v300-update-'));
  const {publicKey,privateKey} = crypto.generateKeyPairSync('ed25519');
  const payload = Buffer.from('mock application package');
  let now = START, safe = true, version = '3.1.0', feeds = 0, downloads = 0, installs = 0;
  function create(extra = {}) {
    const updater = new AppUpdater({
      version:'3.0.0', dataRoot:directory, clock:()=>now,
      config:{publicKey,feeds:['https://updates.test/latest.json'],downloadPrefixes:['']},
      canInstall:()=>safe,
      request:async url=>{
        if (url.endsWith('.zip')) { downloads++; return new Response(payload); }
        feeds++;
        const release = {
          version, url:`https://github.com/MREASENTO/CellStation/releases/download/v${version}/CellStation-v${version}-win64.zip`,
          sha256:crypto.createHash('sha256').update(payload).digest('hex'), size:payload.length,
        };
        return new Response(JSON.stringify({
          release, signature:crypto.sign(null,Buffer.from(canonical(release)),privateKey).toString('base64'),
        }));
      },
      onInstall:async()=>{installs++;},
      ...extra,
    });
    t.after(()=>updater.close());
    return updater;
  }
  return {create, setTime:time=>{now=time;}, setSafe:value=>{safe=value;},
    setVersion:value=>{version=value;}, counts:()=>({feeds,downloads,installs})};
}

test('periodic checks retain the first detection time and install only after thirty minutes and when idle', async t=>{
  const f = fixture(t), updater = f.create();
  await updater.startup();
  assert.equal(updater.publicState().availableVersion, '3.1.0');
  assert.equal(updater.publicState().autoInstallAt, START+30*MINUTE);
  f.setTime(START+10*MINUTE-1);
  await updater.poll();
  assert.equal(f.counts().feeds,1);
  f.setTime(START+10*MINUTE);
  await updater.poll();
  assert.equal(f.counts().feeds,2);
  f.setTime(START+30*MINUTE-1);
  await updater.poll();
  assert.equal(updater.publicState().autoInstallAt, START+30*MINUTE);
  assert.equal(f.counts().downloads,0);
  f.setTime(START+30*MINUTE);
  f.setSafe(false);
  await updater.poll();
  assert.equal(updater.publicState().status,'deferred');
  assert.equal(f.counts().downloads,0);
  f.setSafe(true);
  f.setTime(START+30*MINUTE+30000);
  await updater.poll();
  assert.equal(f.counts().installs,1);
});

test('restart preserves the same version deadline and a newly detected version gets a fresh countdown', async t=>{
  const f = fixture(t), original = f.create();
  await original.startup();
  original.settings({auto:true,mirrors:[]});
  original.close();
  f.setTime(START+20*MINUTE);
  const restarted = f.create();
  await restarted.startup();
  assert.equal(restarted.publicState().autoInstallAt, START+30*MINUTE);
  f.setVersion('3.2.0');
  f.setTime(START+30*MINUTE);
  await restarted.poll();
  assert.equal(restarted.publicState().availableVersion,'3.2.0');
  assert.equal(restarted.publicState().autoInstallAt,START+60*MINUTE);
  assert.equal(f.counts().downloads,0);
});

test('manual install bypasses the countdown, but a task starting during validation defers restart and keeps the download', async t=>{
  const f = fixture(t);
  let attempts = 0, restarts = 0;
  const updater = f.create({onInstall:async (_file,_release,canProceed)=>{
    if (++attempts===1) f.setSafe(false);
    if (!canProceed()) return false;
    restarts++;
    return true;
  }});
  updater.settings({auto:false,mirrors:[]});
  await updater.startup();
  f.setTime(START+40*MINUTE);
  await updater.poll();
  assert.equal(f.counts().feeds,2);
  assert.equal(f.counts().downloads,0);
  await updater.install();
  assert.equal(updater.publicState().status,'deferred');
  assert.equal(restarts,0);
  f.setSafe(true);
  f.setTime(START+40*MINUTE+30000);
  await updater.poll();
  assert.equal(restarts,1);
  assert.equal(f.counts().downloads,1);
});

test('desktop update gate covers prewarm, active work, upcoming reviews and website recovery', ()=>{
  let otherWork = false, imminent = false;
  const data = {config:{enabled:true,prewarmSeconds:120,graceSeconds:60},jobs:{}};
  const job = {id:'slot',releaseAt:START+6*MINUTE};
  const manager = {
    hasPendingLocalWork:()=>otherWork, autoActivation:{imminent:()=>imminent},
    scheduler:{busy:new Map(),prepared:new Map(),plan:days=>{assert.equal(days,2);return [job];}},
    operations:{}, store:{data},
  };
  assert.equal(canInstallUpdate(manager,START),false);
  assert.equal(canInstallUpdate(manager,START-1),true);
  data.jobs.slot = {status:'success'};
  assert.equal(canInstallUpdate(manager,START),true);
  data.jobs.review = {status:'needs_review',review:{state:'waiting',nextAt:START+MINUTE}};
  assert.equal(canInstallUpdate(manager,START),false);
  data.jobs.review.review.nextAt = START+5*MINUTE;
  data.jobs.recovery = {status:'failed',date:'2026-12-09',start:'09:00',recovery:{state:'waiting',nextAt:START+2*MINUTE}};
  assert.equal(canInstallUpdate(manager,START),false);
  data.config.enabled = false;
  assert.equal(canInstallUpdate(manager,START),true);
  for (const field of ['busy','prepared']) {
    manager.scheduler[field].set('job',true);
    assert.equal(canInstallUpdate(manager,START),false);
    manager.scheduler[field].clear();
  }
  otherWork = true;
  assert.equal(canInstallUpdate(manager,START),false);
  otherWork = false;
  imminent = true;
  assert.equal(canInstallUpdate(manager,START),false);
});
