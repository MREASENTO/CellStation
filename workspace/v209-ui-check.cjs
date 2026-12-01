'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { createManager } = require('./manager-server.cjs');
const { Reviews } = require('./reviews.cjs');
const { fakeSession } = require('./batch-session-fixture.cjs');

const output = path.resolve(__dirname, '../work/v209-qa');
fs.mkdirSync(output, { recursive: true });
const temp = fs.mkdtempSync(path.join(output, 'ui-'));
process.env.TEMP = process.env.TMP = temp;
const now = Date.parse('2026-11-28T12:00:00+08:00');
const date = '2026-12-05';
const oldDate = '2026-10-15';
const gate = () => Promise.withResolvers();

async function main() {
  const first = gate(), second = gate(), stopping = gate();
  let cancelling = false, saves = 0;
  const queried = [];
  const manager = await createManager({
    directory: temp, operationsRoot: temp, port: 0, runScheduler: false, clock: () => now,
    vault: { protect: async s => 'mock:' + s, unprotect: async s => s.slice(5) },
    workerFactory: () => ({
      sessionState: () => ({ loginAttempts: 1, reused: 2, reconnects: 0 }),
      close: async () => {},
    }),
    siteAppointmentsFactory: () => ({
      active: false, publicState: () => ({ rows: [] }), cancel: async () => {}, close: async () => {},
    }),
    reviewFactory: store => {
      const reviews = new Reviews(store, temp, {
        clock: () => now,
        bookingApi: {
          preflightBooking: async () => ({ alreadyExists: false, userId: '17' }),
          prepareBooking: async () => ({ alreadyExists: false }),
          commitBooking: async (_page, _request, options) => {
            options.beforeSave();
            saves++;
            return { status: 'created', reservationId: 17, confirmedAt: now };
          },
        },
      });
      reviews.session = async target => {
        const entry = fakeSession(target.account.id, target.rules.equipmentId);
        reviews.sessions.set(target.job.id, entry);
        return entry;
      };
      reviews.open = async (page, rules) => page.setEquipment(rules.equipmentId);
      reviews.query = async ({ job }) => {
        queried.push([job.start, job.equipment.equipmentId]);
        if (cancelling) { await stopping.promise; return { match: null }; }
        if (job.start==='08:30' && job.equipment.equipmentId===51) {
          await first.promise;
          return { match: { id: 99 } };
        }
        if (job.start==='08:30') { await second.promise; return { match: null }; }
        throw new Error('模拟网站查询失败');
      };
      return reviews;
    },
  });
  let browser;
  try {
    await manager.store.saveAccount({ username: 'mock-user', owner: '模拟使用人', password: 'dummy', enabled: true });
    manager.store.setEquipments([{ equipmentId: 51, equipmentName: '模拟设备 A' }, { equipmentId: 52, equipmentName: '模拟设备 B' }]);
    const jobs = manager.scheduler.plan(1, true).filter(job => job.available && job.windowId==='w1');
    assert.equal(jobs.length, 8);
    const review = { protocol: 3, state: 'failed', stage: 'finished', manualRequired: true, nextAt: null };
    for (const [index, status] of ['failed', 'needs_review', 'needs_review', 'success'].entries()) {
      manager.store.job(jobs[index], { status, message: '模拟待处理记录', review: status==='needs_review' ? review : undefined });
    }
    const older = {
      ...jobs[0], id: 'historical-mock', date: oldDate, status: 'needs_review',
      releaseAt: Date.parse('2026-10-08T09:00:00+08:00'), diagnosticId: 'mock-diagnostic',
      message: '超出最近二百条的模拟记录', review,
      timeline: [{ at: now, elapsedMs: 1.125, step: 'ready', detail: '模拟准备步骤' }],
    };
    manager.store.job(older, older);
    for (let n = 0; n < 205; n++) {
      const id = 'mock-recent-' + n;
      manager.store.data.jobs[id] = { ...older, id, date: '2026-10-25', releaseAt: older.releaseAt + 864000000,
        status: 'success', timeline: [], diagnosticId: null, message: '模拟近期记录', review: null };
    }
    manager.store.persist();

    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const get = selector => page.locator(selector);
    const nav = view => get(`.nav[data-view="${view}"]`).click();
    const batchStatus = text => page.waitForFunction(value => document.querySelector('#batch-status').textContent.includes(value), text);
    const historyRow = id => get('#history-table tr').filter({ has: get(`[data-job-id="${id}"]`) });
    await page.goto(manager.url);
    await get('#plan-list .plan-group').first().waitFor();
    assert.match(await get('#plan-list').innerText(), /已确认 1\/8/);
    assert.equal(await get('#view-overview .review-actions').count(), 0);
    assert.equal(await get('#batch-live').isVisible(), false);
    assert.match(await get('#batch-rebook').innerText(), /（3）/);

    await get('#batch-rebook').click();
    await batchStatus('0/3 · 正在处理 08:30–09:00 · 模拟设备 A');
    assert.equal(await get('#batch-progress').evaluate(e => e.value), 0);
    assert.equal(await get('#batch-rebook').isDisabled(), true);
    first.resolve();
    await batchStatus('1/3 · 正在处理 08:30–09:00 · 模拟设备 B');
    assert.equal(await get('#batch-progress').evaluate(e => e.value), 1);
    await page.screenshot({ path: path.join(output, '首页_批量运行中.png') });

    await get('#plan-date').fill(oldDate);
    assert.match(await get('#batch-status').innerText(), new RegExp(date));
    await get('#simulate-button').click();
    assert.equal(await get('#summary-date').inputValue(), oldDate);
    const olderReport = get('#summary-rows tr').filter({ hasText: older.message });
    await olderReport.getByRole('button', { name: '查看执行记录' }).click();
    const oldRow = historyRow(older.id);
    await oldRow.waitFor();
    assert.equal(await get('#history-table tr').count(), 1);
    assert.equal(await oldRow.getByRole('button', { name: '重新核对', exact: true }).isDisabled(), true);
    await oldRow.getByText('查看步骤时间与耗时（毫秒）').click();
    assert.match(await oldRow.innerText(), /\+1\.125 ms/);
    assert.equal(await oldRow.getByRole('button', { name: '查看诊断截图' }).isVisible(), true);
    second.resolve();
    await oldRow.getByRole('button', { name: '重新核对', exact: true }).waitFor();
    await page.waitForFunction(id => !document.querySelector(`[data-job-id="${id}"] [data-action=rebook]`).disabled, older.id);
    assert.equal(saves, 1);
    assert.deepEqual(queried, [['08:30',51], ['08:30',52], ['09:00',51]]);

    await get('#history-all').click();
    assert.equal(await get('#history-table tr').count(), 200);
    await get('#batch-results summary').click();
    assert.match(await get('#batch-result-heading').innerText(), /2026-12-05 · 已完成 · 3\/3/);
    assert.match(await get('#batch-breakdown').innerText(), /补约成功 1 · 已有预约 1 · 需核对 1/);
    assert.match(await get('#batch-session-stats').innerText(), /登录 1 次 · 复用 2 次/);
    assert.equal(await get('#batch-rows tr').count(), 3);
    await page.screenshot({ path: path.join(output, '执行记录_批量结果.png') });

    await nav('overview');
    assert.equal(await get('#batch-live').isVisible(), false);
    assert.equal(await get('#batch-results').isVisible(), false);
    await page.reload();
    await get('#plan-list .plan-group').first().waitFor();
    assert.equal(await get('#batch-live').isVisible(), false);
    assert.equal(await get('#toast').isVisible(), false);
    assert.match(await get('#plan-list').innerText(), /已确认 3\/8/);
    await page.screenshot({ path: path.join(output, '首页_简要概览.png') });
    await get('#simulate-button').click();
    await get('#summary-rows tr').filter({ hasText: '模拟设备 B' }).first().waitFor();
    assert.equal(await get('#summary-date').inputValue(), date);
    assert.match(await get('#summary-stats').innerText(), /成功 2 · 已存在 1/);
    assert.equal(await get('#summary-rows [data-action=rebook]').count(), 0);
    assert.equal(await get('#summary-rows button').count(), 4);
    assert.match(await get('#summary-accounts tr').first().innerText(), /模拟使用人/);
    const exported = page.waitForResponse(response => response.url().endsWith('/api/summary/export') && response.ok());
    await get('#export-summary').click();
    const { files } = await (await exported).json();
    assert.equal(JSON.parse(fs.readFileSync(files.find(file => file.endsWith('.json')), 'utf8')).date, date);
    assert.ok(fs.readFileSync(files.find(file => file.endsWith('.csv')), 'utf8').includes('模拟设备 B'));
    await page.screenshot({ path: path.join(output, '每日汇总.png') });

    const late = gate(), oldRequested = gate();
    await page.route('**/api/summary', async route => {
      if (route.request().postDataJSON().date===oldDate) {
        const response = await route.fetch();
        oldRequested.resolve();
        await late.promise;
        return route.fulfill({ response });
      }
      return route.continue();
    });
    await get('#summary-date').fill(oldDate);
    await oldRequested.promise;
    await get('#summary-date').fill(date);
    await get('#summary-rows tr').filter({ hasText: '模拟设备 B' }).first().waitFor();
    late.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    assert.equal(await olderReport.count(), 0);

    cancelling = true;
    await nav('overview');
    await get('#batch-rebook').click();
    await batchStatus('0/1 · 正在处理 09:00–09:30');
    await get('#batch-stop').click();
    await batchStatus('正在停止');
    stopping.resolve();
    await get('#batch-live').waitFor({ state: 'hidden' });
    await nav('history');
    assert.match(await get('#batch-result-heading').innerText(), /已停止/);
    assert.equal(saves, 1);
    assert.equal(manager.store.data.config.enabled, false);

    await nav('overview');
    await page.setViewportSize({ width: 390, height: 844 });
    for (const view of ['overview', 'history', 'reports']) {
      await nav(view);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, view);
    }
    assert.deepEqual(errors, []);
    fs.writeFileSync(path.join(output, '界面验证.json'), JSON.stringify({
      passed: true, simulatedSaves: saves, realReservationsSubmitted: 0, realMessagesSent: 0,
      checks: ['实时进度、处理中翻页、完成和停止后收起、刷新不复现旧进度',
        '多设备计划与每日汇总、按账号统计、CSV和JSON导出、过期日期响应不覆盖',
        '历史单条跳转、重新核对、毫秒级步骤、诊断入口、窄屏无横向溢出'],
    }, null, 2));
    console.log('V209_UI_OK');
  } finally {
    first.resolve();
    second.resolve();
    stopping.resolve();
    await browser?.close();
    await manager.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
