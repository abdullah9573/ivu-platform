/* @ds-bundle: {"format":4,"namespace":"IVU","components":[{"name":"Button"},{"name":"StatusChip"},{"name":"AIBadge"},{"name":"Card"},{"name":"NextStepCard"},{"name":"StatTile"},{"name":"NavItem"},{"name":"TextField"},{"name":"SegmentedControl"},{"name":"DataTable"},{"name":"ProgressBar"},{"name":"Stepper"},{"name":"Banner"},{"name":"EmptyState"},{"name":"Avatar"},{"name":"WhiteboardNode"}]} */
(function () {
  var R = window.React, h = R.createElement;
  function cx() { return Array.prototype.filter.call(arguments, Boolean).join(' '); }
  function rest(p, omit) { var o = {}; for (var k in p) if (omit.indexOf(k) < 0) o[k] = p[k]; return o; }
  var ICON = {
    home: 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z', book: 'M4 4h11a3 3 0 0 1 3 3v13H7a3 3 0 0 1-3-3zM4 17a3 3 0 0 1 3-3h11',
    task: 'M9 3h6v3H9zM7 4.5H5V21h14V4.5h-2M9 12h6M9 16h4', chart: 'M4 20V11M10 20V5M16 20v-7M21 20H3', card: 'M3 6h18v12H3zM3 10h18M7 15h3',
    help: 'M4 5h16v11H9l-5 4z', check: 'M4 12l5 5L20 6', ai: 'M12 3l2 5 5 2-5 2-2 5-2-5-5-2 5-2z', info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 7.5v.5',
    alert: 'M12 3l10 18H2zM12 10v4M12 17.5v.5', inbox: 'M3 13l3-8h12l3 8v6H3zM3 13h5l1 2h6l1-2h5', wifi: 'M2 9a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M12 19.5v.5M3 3l18 18'
  };
  function Icon(p) { return h('svg', { width: p.size || 20, height: p.size || 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, h('path', { d: ICON[p.name] || p.name })); }
  function Button(p) {
    var v = p.variant || 'secondary';
    var props = rest(p, ['variant', 'size', 'href', 'className', 'children']);
    props.className = cx('ivu-btn', v !== 'secondary' && 'ivu-btn-' + v, p.size === 'lg' && 'ivu-btn-lg', p.className);
    if (p.href) { props.href = p.href; return h('a', props, p.children); }
    if (!props.type) props.type = 'button';
    return h('button', props, p.children);
  }
  function StatusChip(p) { return h('span', { className: 'ivu-chip ivu-chip-' + (p.tone || 'neutral') }, p.dot ? h('span', { className: 'ivu-dot', 'aria-hidden': 'true' }) : null, p.children); }
  function AIBadge(p) { return h('span', { className: 'ivu-chip ivu-chip-ai' }, h(Icon, { name: 'ai', size: 14 }), p.checkedBy ? 'AI · checked by ' + p.checkedBy : (p.children || 'AI')); }
  function Card(p) { return h('section', { className: cx('ivu-card', p.className), style: p.style }, p.title ? h('h2', { className: 'ivu-card-title' }, p.title) : null, p.children); }
  function NextStepCard(p) {
    return h('section', { className: 'ivu-next', 'aria-label': 'Up next' },
      h('div', { style: { flex: '1 1 380px', display: 'flex', flexDirection: 'column', gap: 8 } },
        h('span', { className: 'ivu-next-over' }, 'Up next'), h('span', { className: 'ivu-next-title' }, p.title), p.meta ? h('span', { className: 'ivu-next-meta' }, p.meta) : null),
      p.actionLabel ? h(Button, { href: p.href, size: 'lg', onClick: p.onAction }, p.actionLabel) : null);
  }
  function StatTile(p) {
    var ink = { good: 'var(--success)', warn: 'var(--warning)', bad: 'var(--danger)' }[p.trend] || 'var(--ink-secondary)';
    return h('div', { className: 'ivu-stat' }, h('span', { className: 'ivu-stat-label' }, p.label), h('span', { className: 'ivu-stat-value' }, p.value), p.note ? h('span', { className: 'ivu-stat-note', style: { color: ink } }, p.note) : null);
  }
  function NavItem(p) { return h('a', { className: 'ivu-nav', href: p.href || '#', 'aria-current': p.current ? 'page' : undefined }, h(Icon, { name: p.icon || 'home' }), h('span', null, p.label), p.badge ? h('span', { className: 'ivu-nav-badge' }, p.badge) : null); }
  var uid = 0;
  function TextField(p) {
    var id = R.useMemo(function () { return p.id || 'ivu-f-' + (++uid); }, []);
    var hintId = id + '-hint';
    return h('div', { className: 'ivu-field' },
      h('label', { className: 'ivu-label', htmlFor: id }, p.label),
      p.hint ? h('span', { className: 'ivu-hint', id: hintId }, p.hint) : null,
      h('input', { id: id, className: 'ivu-input', type: p.type || 'text', defaultValue: p.defaultValue, placeholder: p.placeholder, 'aria-invalid': p.error ? 'true' : undefined, 'aria-describedby': p.hint || p.error ? hintId : undefined, onChange: p.onChange }),
      p.error ? h('span', { className: 'ivu-error', role: 'alert' }, p.error) : null);
  }
  function SegmentedControl(p) {
    var s = R.useState(p.value || (p.options && p.options[0])); var val = s[0], set = s[1];
    return h('div', { className: 'ivu-seg', role: 'radiogroup', 'aria-label': p.label },
      (p.options || []).map(function (o) { return h('button', { key: o, type: 'button', role: 'radio', 'aria-checked': o === val ? 'true' : 'false', onClick: function () { set(o); p.onChange && p.onChange(o); } }, o); }));
  }
  function DataTable(p) {
    var cols = p.columns || [];
    return h('div', { className: 'ivu-table-wrap' }, h('table', { className: 'ivu-table' },
      p.caption ? h('caption', { style: { position: 'absolute', left: -9999 } }, p.caption) : null,
      h('thead', null, h('tr', null, cols.map(function (c) { return h('th', { key: c.key, scope: 'col', style: { width: c.width, textAlign: c.align || 'left' } }, c.label); }))),
      h('tbody', null, (p.rows || []).map(function (r, i) {
        return h('tr', { key: i }, cols.map(function (c, j) {
          var v = c.render ? c.render(r) : r[c.key];
          return j === 0 ? h('th', { key: c.key, scope: 'row' }, v) : h('td', { key: c.key, style: { textAlign: c.align || 'left' } }, v);
        }));
      }))));
  }
  function ProgressBar(p) {
    var pct = Math.max(0, Math.min(100, p.value || 0));
    var fill = { good: 'var(--success-solid)', warn: 'var(--warning-solid)' }[p.tone] || 'var(--primary)';
    return h('div', { className: 'ivu-progress' },
      p.label ? h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 14, gap: 12 } }, h('span', null, p.label), h('span', { style: { fontWeight: 600 } }, p.valueText || pct + '%')) : null,
      h('div', { className: 'ivu-progress-track', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': p.label }, h('div', { className: 'ivu-progress-fill', style: { width: pct + '%', background: fill } })));
  }
  function Stepper(p) {
    var cur = p.current || 1;
    return h('ol', { className: 'ivu-steps', 'aria-label': p.label || 'Steps' }, (p.steps || []).map(function (s, i) {
      var n = i + 1, state = n < cur ? 'done' : n === cur ? 'now' : 'todo';
      return h('li', { key: s, className: cx('ivu-step', state !== 'todo' && 'ivu-step-' + state), 'aria-current': state === 'now' ? 'step' : undefined },
        h('span', { className: 'ivu-step-num' }, state === 'done' ? '✓' : n), s);
    }));
  }
  function Banner(p) {
    var tone = p.tone || 'info'; var icon = { info: 'info', warning: 'alert', danger: 'alert', success: 'check' }[tone];
    return h('div', { className: 'ivu-banner ivu-banner-' + tone, role: tone === 'danger' ? 'alert' : 'note' }, h(Icon, { name: icon }), h('div', null, p.title ? h('strong', null, p.title + ' ') : null, p.children));
  }
  function EmptyState(p) {
    return h('div', { className: 'ivu-empty' }, h('span', { className: 'ivu-empty-icon' }, h(Icon, { name: p.icon || 'inbox', size: 24 })),
      h('h3', { className: 'ivu-empty-title' }, p.title), p.text ? h('p', { className: 'ivu-empty-text' }, p.text) : null,
      p.actionLabel ? h(Button, { variant: 'primary', href: p.href, onClick: p.onAction }, p.actionLabel) : null);
  }
  function Avatar(p) { var s = p.size || 40; return h('span', { className: cx('ivu-avatar', p.ai && 'ivu-avatar-ai'), style: { width: s, height: s, fontSize: Math.round(s * 0.36) }, 'aria-label': p.name, role: 'img' }, p.initials); }
  function WhiteboardNode(p) { return h('div', { className: 'ivu-wb ivu-wb-' + (p.kind || 'input') }, h('span', null, p.children), p.sub ? h('span', { className: 'ivu-wb-sub' }, p.sub) : null); }
  window.IVU = Object.assign(window.IVU || {}, { Button: Button, StatusChip: StatusChip, AIBadge: AIBadge, Card: Card, NextStepCard: NextStepCard, StatTile: StatTile, NavItem: NavItem, TextField: TextField, SegmentedControl: SegmentedControl, DataTable: DataTable, ProgressBar: ProgressBar, Stepper: Stepper, Banner: Banner, EmptyState: EmptyState, Avatar: Avatar, WhiteboardNode: WhiteboardNode, Icon: Icon });
})();
