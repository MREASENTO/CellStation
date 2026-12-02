'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { createManager } = require('./manager-server.cjs');

const output = path.resolve(__dirname, '../work/v300-qa');
fs.mkdirSync(output, {recursive:true});
const temp = fs.mkdtempSync(path.join(output, 'ui-'));
process.env.TEMP = process.env.TMP = temp;
const now = Date.parse('2026-12-02T12:00:00+08:00');
const date = '2026-12-09';

async function main() {
  let available = false;
  const updater = {
    check:async()=>{available=!available;},
    publicState:()=>({
      version:'3.0.0', auto:true, mirrors:[], progress:0,
      status:available?'available':'up_to_date', message:available?'发现新版本 3.1.0':'当前 3.0.0 已是最新版本',
      availableVersion:available?'3.1.0':null, autoInstallAt:available?now+30*60000:null,
    }),
  };
  const manager = await createManager({
    directory:temp, operationsRoot:temp, port:0, runScheduler:false, clock:()=>now, updater,
    vault:{protect:async value=>'mock:'+value, unprotect:async value=>value.slice(5)},
    workerFactory:()=>({close:async()=>{}}),
  });
  let browser;
  try {
    const {store, scheduler} = manager;
    for (const name of ['A','B']) {
      await store.saveAccount({username:'mock-'+name,owner:'模拟使用人 '+name,password:'dummy',enabled:true});
    }
    store.setEquipments([{equipmentId:51,equipmentName:'模拟设备 A'},{equipmentId:52,equipmentName:'模拟设备 B'}]);
    const jobs = scheduler.plan(1, true).filter(job=>job.available && job.windowId==='w1' && job.start==='08:30');
    assert.equal(jobs.length,2);
    store.job(jobs[0],{status:'success'});
    store.job(jobs[1],{status:'failed',message:'模拟预约失败记录'});

    browser = await chromium.launch({channel:'chrome',headless:true});
    const page = await browser.newPage({viewport:{width:1600,height:1000}});
    const errors = [];
    page.on('pageerror',error=>errors.push(error.message));
    const get = selector=>page.locator(selector);
    const nav = name=>get(`.nav[data-view="${name}"]`).click();
    await page.goto(manager.url);
    const rows = get('#plan-list .slot-row').filter({hasText:'08:30–09:00'});
    await rows.first().waitFor();
    assert.equal(await rows.count(),2);
    assert.match(await rows.filter({hasText:'模拟设备 A'}).innerText(),/预约成功/);
    assert.match(await rows.filter({hasText:'模拟设备 B'}).innerText(),/执行失败/);
    const plan = await get('.plan-panel').boundingBox();
    const tools = await get('.overview-tools').boundingBox();
    assert.ok(plan.width<=736);
    assert.ok(tools.x>=plan.x+plan.width && tools.y===plan.y);
    assert.equal(await get('.overview-tools .stats article').count(),4);
    assert.equal(await get('.overview-tools #open-personal-site').isVisible(),true);
    const colors = await rows.evaluateAll(elements=>elements.map(row=>getComputedStyle(row).backgroundColor));
    assert.notEqual(colors[0],colors[1]);
    const statuses = await rows.locator('.slot-status').evaluateAll(elements=>elements.map(status=>Math.round(status.getBoundingClientRect().left)));
    assert.equal(statuses[0],statuses[1]);
    assert.ok((await get('#summary-stats').boundingBox()).y < (await rows.first().boundingBox()).y);
    assert.match(await get('#summary-stats').innerText(),/成功 1 · 已存在 0 · 失败 1/);
    assert.equal(await get('#summary-accounts').isVisible(),false);
    await page.screenshot({path:path.join(output,'首页_紧凑时段表.png')});
    await get('#plan-summary summary').click();
    assert.equal(await get('#summary-accounts').isVisible(),true);
    assert.equal(await get('#export-summary').isVisible(),true);
    const home = get('.side-bottom .site-home-link');
    assert.equal(await home.innerText(),'复旦大学附属中山医院大型仪器共享管理系统');
    assert.equal(await home.getAttribute('href'),'https://healthlab.zs-hospital.sh.cn/genee/');
    assert.equal(await home.getAttribute('target'),'_blank');

    assert.equal(await get('.nav[data-view=windows],#view-windows').count(),0);
    await nav('accounts');
    await get('#assignment-table select').first().waitFor();
    assert.equal(await get('#view-accounts #window-editor input').count(),5);
    assert.equal(await get('#assignment-date').inputValue(),date);
    const account = get('#view-accounts #assignment-table select').first();
    const previous = await account.inputValue();
    const other = store.accounts().find(entry=>entry.id!==previous).id;
    const saved = page.waitForResponse(response=>response.url().endsWith('/api/assignments/account') && response.ok());
    await account.selectOption(other);
    await saved;
    assert.equal(store.assignmentView(date).mapping.w1,other);

    await nav('settings');
    assert.equal(await get('#view-settings > :first-child').getAttribute('id'),'update-settings');
    assert.equal(await get('#nav-update-dot').isVisible(),false);
    assert.equal(await get('#setting-captcha-retries').inputValue(),'9');
    await get('#update-check').click();
    await get('#nav-update-dot').waitFor();
    assert.match(await get('.nav[data-view=settings]').getAttribute('aria-label'),/3\.1\.0/);
    assert.match(await get('#update-install-time').innerText(),/12:30/);
    assert.equal(await get('#update-install').isVisible(),true);
    await page.screenshot({path:path.join(output,'设置_版本提醒.png')});
    await nav('overview');
    assert.equal(await get('#nav-update-dot').isVisible(),true);
    await nav('settings');
    await get('#update-check').click();
    await get('#nav-update-dot').waitFor({state:'hidden'});
    assert.equal(await get('#update-install').isVisible(),false);
    await nav('overview');
    for (const width of [940,390]) {
      await page.setViewportSize({width,height:844});
      assert.ok((await get('.overview-tools').boundingBox()).y < (await get('.plan-panel').boundingBox()).y);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      assert.equal(await get('#plan-list').evaluate(element=>element.scrollWidth>element.clientWidth),false);
    }
    assert.equal(await home.isVisible(),true);
    assert.deepEqual(errors,[]);
    fs.writeFileSync(path.join(output,'界面验证.json'),JSON.stringify({
      passed:true, realReservationsSubmitted:0, realMessagesSent:0,
      checks:['宽屏右栏含原预约入口及四项指标，窄屏恢复单列','表格宽度、交替底色与结果对齐','当日统计移至时段列表顶部','账号页调整时段与分配',
        '更新置顶、提示圆点与预计时间','侧栏医院网站链接、窄屏和 OCR 设置'],
    },null,2));
    console.log('V300_UI_OK');
  } finally {
    await browser?.close();
    await manager.close();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
