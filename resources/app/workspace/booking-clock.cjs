'use strict';

const fs = require('node:fs');
const dgram = require('node:dgram');
const { randomInt } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { addDays, shanghaiDate } = require('./schedule-logic.cjs');

const TIME_SERVERS = ['ntp.aliyun.com', 'time.cloudflare.com'];
const NTP_EPOCH = 2208988800;
const UINT32_RANGE = 2 ** 32;
const QUERY_TIMEOUT_MS = 2500;
const MAX_OFFSET_MS = 10 * 60 * 1000;
const RECHECK_MS = 60 * 1000;

function writeTransmitTime(packet, sentAt) {
  const seconds = Math.floor(sentAt / 1000);
  packet.writeUInt32BE((seconds + NTP_EPOCH) >>> 0, 40);
  packet.writeUInt32BE(Math.floor((sentAt - seconds * 1000) / 1000 * UINT32_RANGE), 44);
  // Keep the time precise to a millisecond while distinguishing requests.
  packet.writeUInt16BE(randomInt(65536), 46);
}

function readTimestamp(packet, index, receivedAt) {
  const seconds = packet.readUInt32BE(index) - NTP_EPOCH;
  const era = Math.round((receivedAt / 1000 - seconds) / UINT32_RANGE);
  return (seconds + era * UINT32_RANGE + packet.readUInt32BE(index + 4) / UINT32_RANGE) * 1000;
}

function readSample(reply, request, sentAt, receivedAt) {
  const version = (reply[0] >> 3) & 7;
  if (reply.length < 48 || reply[0] >> 6 === 3 || (reply[0] & 7) !== 4 ||
      ![3, 4].includes(version) || reply[1] < 1 || reply[1] > 15 ||
      !reply.subarray(24, 32).equals(request.subarray(40, 48)) ||
      reply.readBigUInt64BE(32) === 0n || reply.readBigUInt64BE(40) === 0n) {
    throw new Error('无效的 NTP 时间响应');
  }
  const serverReceived = readTimestamp(reply, 32, receivedAt);
  const serverSent = readTimestamp(reply, 40, receivedAt);
  const roundTrip = receivedAt - sentAt - (serverSent - serverReceived);
  const offset = (serverReceived - sentAt + serverSent - receivedAt) / 2;
  if (serverSent < serverReceived || roundTrip < -5 || roundTrip > 1000 || Math.abs(offset) > MAX_OFFSET_MS) {
    throw new Error('NTP 时差或往返时延超出可用范围');
  }
  // Use the conservative edge of the measured interval for opening-time checks.
  return { offsetMs:Math.floor(offset - Math.max(roundTrip, 0) / 2), roundTrip };
}

function queryTimeServer(host) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const request = Buffer.alloc(48);
    request[0] = 0x23;
    let sentAt, sentTick, finished = false;
    const timeout = setTimeout(() => finish(new Error('NTP 校时超时')), QUERY_TIMEOUT_MS);
    function finish(error, sample) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      socket.close();
      if (error) reject(error);
      else resolve(sample);
    }
    socket.on('error', finish);
    socket.once('message', reply => {
      const receivedAt = Date.now();
      try {
        if (Math.abs(receivedAt - sentAt - (performance.now() - sentTick)) > 100) {
          throw new Error('校时期间系统时钟已变化');
        }
        finish(null, readSample(reply, request, sentAt, receivedAt));
      } catch (error) { finish(error); }
    });
    socket.connect(123, host, () => {
      if (finished) return;
      sentAt = Date.now();
      sentTick = performance.now();
      writeTransmitTime(request, sentAt);
      socket.send(request, error => { if (error) finish(error); });
    });
  });
}

async function networkOffset() {
  const replies = await Promise.allSettled(TIME_SERVERS.map(queryTimeServer));
  const samples = replies.filter(result => result.status === 'fulfilled').map(result => result.value);
  if (!samples.length) throw new Error('联网校时暂不可用');
  samples.sort((a, b) => a.roundTrip - b.roundTrip);
  if (samples.length > 1 && Math.abs(samples[0].offsetMs - samples[1].offsetMs) > 1000) {
    throw new Error('联网时间源差异过大');
  }
  return samples[0].offsetMs;
}

class BookingClock {
  constructor(file, { wall = Date.now, monotonic = () => performance.now(), sample = networkOffset } = {}) {
    this.file = file;
    this.wall = wall;
    this.monotonic = monotonic;
    this.sample = sample;
    this.offsetMs = 0;
    this.syncedAt = null;
    this.retryAt = 0;
    this.running = false;
    this.closed = false;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Number.isInteger(saved.offsetMs) && Math.abs(saved.offsetMs) <= MAX_OFFSET_MS &&
          Number.isFinite(saved.syncedAt) && saved.syncedAt > 0 && saved.syncedAt <= wall() + MAX_OFFSET_MS) {
        this.offsetMs = saved.offsetMs;
        this.syncedAt = saved.syncedAt;
      }
    } catch { /* A first run or invalid cache can use the system clock. */ }
  }

  now = () => this.wall() + this.offsetMs;

  syncedToday() {
    return this.syncedAt !== null && shanghaiDate(this.syncedAt) === shanghaiDate(this.now());
  }

  async syncIfDue() {
    if (this.pending) return this.pending;
    if (this.closed || this.syncedToday() || this.monotonic() < this.retryAt) return false;
    this.pending = Promise.resolve().then(this.sample).then(offsetMs => {
      if (this.closed) return false;
      if (!Number.isInteger(offsetMs) || Math.abs(offsetMs) > MAX_OFFSET_MS) throw new Error('无效的校时偏差');
      this.offsetMs = offsetMs;
      this.syncedAt = this.now();
      this.retryAt = 0;
      try {
        const temporary = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify({offsetMs, syncedAt:this.syncedAt}), {encoding:'utf8', mode:0o600});
        fs.renameSync(temporary, this.file);
      } catch { /* Keep a valid in-memory calibration if the cache is unwritable. */ }
      return true;
    }).catch(() => {
      this.retryAt = this.monotonic() + RECHECK_MS;
      return false;
    }).finally(() => { this.pending = null; });
    return this.pending;
  }

  nextCheckDelay() {
    const now = this.now();
    const midnight = Date.parse(addDays(shanghaiDate(now), 1) + 'T00:00:00+08:00');
    return Math.max(1, this.syncedToday() ? Math.min(RECHECK_MS, midnight - now) : this.retryAt - this.monotonic());
  }

  start() {
    if (this.running || this.closed) return;
    this.running = true;
    const arm = delay => {
      this.timer = setTimeout(async () => {
        await this.syncIfDue();
        if (!this.closed) arm(this.nextCheckDelay());
      }, delay);
      this.timer.unref();
    };
    arm(0);
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}

module.exports = { BookingClock, networkOffset };
