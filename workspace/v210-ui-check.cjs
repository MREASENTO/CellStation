'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { createManager } = require('./manager-server.cjs');

const output = path.resolve(__dirname, '../work/v210-qa');
fs.mkdirSync(output, { recursive: true });
const temp = fs.mkdtempSync(path.join(output, 'ui-'));
process.env.TEMP = process.env.TMP = temp;
const now = Date.parse('2026-12-02T12:00:00+08:00');
const date = '2026-12-09';
const oldDate = '2026-10-15';

async function main() {
  const manager = await createManager({
    directory: temp, operationsRoot: temp, port: 0, runScheduler: false, clock: () => now,
    vault: { protect: async s => 'mock:' + s, unprotect: async s => s.slice(5) },
    workerFactory: () => ({ close: async () => {} }),
  });
  const late = Promise.withResolvers();
  let browser;
  try {
    const { store, scheduler } = manager;
    await store.saveAccount({ username: 'mock-user', owner: '模拟使用人', password: 'dummy', enabled: true });
    store.setEquipments([{ equipmentId: 51, equipmentName: '模拟设备 A' }, { equipmentId: 52, equipmentName: '模拟设备 B' }]);
    const jobs = scheduler.plan(1, true).filter(job => job.available && job.windowId==='w1');
    assert.equal(jobs.length, 8);
    const expected = [
      ['failed', '执行失败', 'bad'],
      ['success', '预约成功', 'good'],
      ['needs_review', '请自主复核', 'review', { review: { protocol: 3, state: 'failed', manualRequired: true } }],
      ['already_exists', '已存在', 'good'],
      ['failed', '等待网站恢复', 'review', { recovery: { state: 'waiting' } }],
      ['prewarm_wait', '预热未完成', 'muted'],
    ];
    for (const [index, [status, , , extra]] of expected.entries()) {
      store.job(jobs[index], { status, message: '模拟结果说明', ...extra });
    }
    const older = {
      ...jobs[0], id: 'historical-mock', date: oldDate, windowId: undefined, windowLabel: undefined,
      start: '07:00', end: '07:30', releaseAt: Date.parse('2026-10-08T07:30:00+08:00'),
      status: 'failed', diagnosticId: 'mock-diagnostic', message: '超过最近二百条的历史结果',
      timeline: [{ at: now, elapsedMs: 1.125, step: 'ready', detail: '模拟准备步骤' }],
    };
    store.job(older, older);
    for (let n = 0; n < 205; n++) {
      const id = 'mock-recent-' + n;
      store.data.jobs[id] = { ...older, id, date: '2026-10-25', releaseAt: older.releaseAt + 864000000,
        status: 'success', message: '模拟近期记录' };
    }
    store.persist();

    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const get = selector => page.locator(selector);
    const slot = job => get('#plan-list .slot-row').filter({
      hasText: job.start+'–'+job.end,
    }).filter({ hasText: job.equipment.equipmentName });
    await page.goto(manager.url);
    const group = get('#plan-list .plan-group[data-window-id=w1]');
    await group.locator('.slot-row').first().waitFor();
    assert.equal(await get('[data-view=reports], #view-reports, #simulate-button, #summary-date').count(), 0);
    assert.equal(await get('#plan-date').inputValue(), date);
    assert.equal(await group.locator('.slot-row').count(), 8);
    assert.match(await group.locator('summary').innerText(), /已确认 2\/8/);
    for (const [index, [, label, tone]] of expected.entries()) {
      const row = slot(jobs[index]);
      assert.equal(await row.locator('.slot-status.'+tone).locator('span').last().innerText(), label);
      assert.equal(await row.getByRole('button', {name: '查看执行记录'}).isVisible(), true);
    }
    assert.match(await slot(jobs[6]).locator('.slot-status').innerText(), /计划中/);
    assert.equal(await slot(jobs[6]).getByRole('button').count(), 0);
    assert.equal(await get('#plan-summary').evaluate(details => details.open), false);
    assert.equal(await get('#view-overview .review-actions').count(), 0);
    assert.equal(await get('#batch-live').isVisible(), false);
    assert.equal(await get('#batch-rebook').isEnabled(), true);
    await get('.plan-panel').screenshot({ path: path.join(output, '首页_逐时段结果.png') });

    await group.locator('summary').click();
    assert.equal(await slot(jobs[0]).isVisible(), false);
    store.job(jobs[0], { status: 'success', message: '模拟更新成功' });
    await group.locator('summary').getByText('已确认 3/8').waitFor();
    assert.equal(await group.evaluate(details => details.open), false);
    await group.locator('summary').click();
    assert.match(await slot(jobs[0]).locator('.slot-status').innerText(), /预约成功/);

    await get('#plan-summary summary').click();
    assert.match(await get('#summary-stats').innerText(), /成功 2 · 已存在 1/);
    assert.deepEqual(await get('#summary-accounts td').allTextContents(), ['模拟使用人', '4', '1.5']);
    const exported = page.waitForResponse(response => response.url().endsWith('/api/summary/export') && response.ok());
    await get('#export-summary').click();
    const { files } = await (await exported).json();
    const report = JSON.parse(fs.readFileSync(files.find(file => file.endsWith('.json')), 'utf8'));
    assert.equal(report.date, date);
    assert.equal(report.success, 2);
    assert.match(fs.readFileSync(files.find(file => file.endsWith('.csv')), 'utf8'), /模拟设备 B/);
    await get('#plan-export-path').getByText(/\.json/).waitFor();

    const olderRow = get('#plan-list .slot-row').filter({ hasText: older.message });
    await get('#plan-date').fill(oldDate);
    await olderRow.waitFor();
    assert.equal(await get('#plan-export-path').textContent(), '');
    await olderRow.getByRole('button', { name: '查看执行记录' }).click();
    const history = get('#history-table tr');
    await history.getByText(older.message).waitFor();
    assert.equal(await history.count(), 1);
    await history.getByText('查看步骤时间与耗时（毫秒）').click();
    assert.match(await history.innerText(), /\+1\.125 ms/);
    assert.equal(await history.getByRole('button', {name: '查看诊断截图'}).isVisible(), true);
    assert.equal(await history.getByRole('button', {name: '重新核对', exact: true}).isVisible(), true);
    await get('.nav[data-view=overview]').click();
    assert.equal(await get('#plan-date').inputValue(), oldDate);

    await get('#plan-date').fill(date);
    await slot(jobs[0]).waitFor();
    await page.route('**/api/summary', async route => {
      if (route.request().postDataJSON().date!==oldDate) return route.continue();
      const response = await route.fetch();
      await late.promise;
      await route.fulfill({ response });
    });
    const oldRequest = page.waitForRequest(request => request.url().endsWith('/api/summary') && request.postDataJSON().date===oldDate);
    await get('#plan-date').fill(oldDate);
    await oldRequest;
    await get('#plan-summary').waitFor({ state: 'hidden' });
    await get('#plan-date').fill(date);
    await slot(jobs[0]).waitFor();
    late.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    assert.equal(await olderRow.count(), 0);
    assert.match(await get('#summary-stats').innerText(), /成功 2 · 已存在 1/);
    assert.equal(await manager.store.data.config.enabled, false);

    for (const width of [800, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      assert.equal(await get('#plan-list').evaluate(element => element.scrollWidth > element.clientWidth), false);
    }
    assert.deepEqual(errors, []);
    fs.writeFileSync(path.join(output, '界面验证.json'), JSON.stringify({
      passed: true, realReservationsSubmitted: 0, realMessagesSent: 0,
      checks: ['首页直接显示逐时段结果、设备和使用人，窗口可收起', '同日状态实时更新，两个设备独立显示',
        '按所选日期统计账号时长和导出 CSV、JSON', '历史时段直达原记录，切换日期防止过期响应覆盖', '窄窗口显示，批量重约入口保留'],
    }, null, 2));
    console.log('V210_HOME_UI_OK');
  } finally {
    late.resolve();
    await browser?.close();
    await manager.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
