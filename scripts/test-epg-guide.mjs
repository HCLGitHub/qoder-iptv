// Run: node --test scripts/test-epg-guide.mjs
// 全屏节目指南：没有 EPG 但源支持时移时按整点兜底，今天聚焦最近已结束的一小时。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EpgGuide } from '../src/ui/EpgGuide.js';

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(c) { this.set.add(c); }
  remove(c) { this.set.delete(c); }
  contains(c) { return this.set.has(c); }
  toggle(c, force) {
    const want = force === undefined ? !this.set.has(c) : !!force;
    if (want) this.set.add(c); else this.set.delete(c);
  }
}

class FakeList {
  constructor() { this._html = ''; this.children = []; }
  set innerHTML(h) { this._html = h; }
  get innerHTML() { return this._html; }
}

class FakeRoot {
  constructor() {
    this.classList = new FakeClassList();
    this.classList.add('hidden');
    this._listeners = {};
    this.byId = {
      'eg-day-list': new FakeList(),
      'eg-chan-col': new FakeList(),
      'eg-prog-col': new FakeList()
    };
  }
  addEventListener(type, fn) { this._listeners[type] = fn; }
  querySelector(sel) {
    return sel.startsWith('#') ? this.byId[sel.slice(1)] || null : null;
  }
  set innerHTML(h) { this._html = h; }
  get innerHTML() { return this._html || ''; }
}

test('guide falls back to hourly catch-up slots when a catch-up channel has no EPG', (t) => {
  const now = new Date(2026, 8, 10, 14, 35, 0).getTime();
  t.mock.method(Date, 'now', () => now);
  const el = new FakeRoot();
  const guide = new EpgGuide(el);
  const ch = { key: 'c1', name: 'C1', chno: '1', catchup: 'append', catchupDays: 7 };
  guide.open([ch], ch.key);
  assert.equal(guide.isOpen(), true);
  assert.equal(guide.progList.length, 14);
  assert.ok(guide.progList.every((p) => p.synthetic));
  assert.equal(guide.progIdx, 13, 'today focuses the most recent finished hour');
  assert.match(el.byId['eg-prog-col'].innerHTML, /class="catchup"/);
  guide.close();

  // 不支持时移时不兜底，节目列仍显示暂无节目单
  const plain = new FakeRoot();
  const g2 = new EpgGuide(plain);
  g2.open([{ key: 'c2', name: 'C2', chno: '2' }], 'c2');
  assert.equal(g2.progList.length, 0);
  assert.doesNotMatch(plain.byId['eg-prog-col'].innerHTML, /data-role="prog"/);
});
