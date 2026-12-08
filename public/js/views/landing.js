import { h, t } from '../ui.js';
import { parseMeeting, newRoomId, newSecret } from '../crypto.js';

export function landing(root, app, { error, left, removed } = {}) {
  const input = h('input', {
    type: 'text', id: 'join-input', name: 'link', placeholder: t('joinPlaceholder'),
    autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-label': t('joinWithLink'),
  });
  const message = h('p', { class: 'form-error', role: 'alert' }, error || '');
  message.hidden = !error;

  const submit = (e) => {
    e.preventDefault();
    const meeting = parseMeeting(input.value);
    if (!meeting) {
      message.textContent = /^[a-z2-9]{16}$/.test(input.value.trim()) ? t('missingKey') : t('invalidLink');
      message.hidden = false;
      input.focus();
      return;
    }
    app.go(meeting);
  };

  const cfg = app.config;
  // A real, throwaway example so the anatomy below is not a made-up string.
  const sample = { room: newRoomId(), secret: newSecret() };

  root.append(
    h('div', { class: 'page' },
      h('header', { class: 'topbar' }, app.logo(), app.themeButton()),
      h('main', { class: 'landing' },
        h('div', { class: 'landing-lead' },
          left && h('div', { class: 'notice' }, h('span', {}, removed ? t('removedTitle') : t('leftTitle')),
            app.meeting && !removed && h('button', { class: 'btn sm', type: 'button', onclick: () => app.go(app.meeting) }, t('rejoin'))),
          h('h1', {}, app.brand.tagline),
          h('p', { class: 'lede' }, t('lede', cfg.maxPeers)),
          h('div', { class: 'cta' },
            h('button', { class: 'btn primary lg', type: 'button', onclick: app.newMeeting }, t('newMeeting')),
            h('form', { class: 'join-form', onsubmit: submit }, input, h('button', { class: 'btn', type: 'submit' }, t('join'))),
          ),
          message,
        ),
        h('figure', { class: 'anatomy' },
          h('figcaption', {}, t('anatomyTitle')),
          h('div', { class: 'url', 'aria-label': t('anatomyTitle') },
            h('span', { class: 'u-host' }, `${location.host}/#`),
            h('span', { class: 'u-room' }, sample.room),
            h('span', { class: 'u-dot' }, '.'),
            h('span', { class: 'u-key' }, sample.secret),
          ),
          h('dl', { class: 'u-legend' },
            h('div', { class: 'u-room-l' }, h('dt', {}, t('roomPart')), h('dd', {}, t('roomPartText'))),
            h('div', { class: 'u-key-l' }, h('dt', {}, t('keyPart')), h('dd', {}, t('keyPartText'))),
          ),
        ),
        h('details', { class: 'how' },
          h('summary', {}, t('howPrivate')),
          t('howPrivateBody').map((p) => h('p', {}, p)),
        ),
      ),
      app.footer(),
    ),
  );
  return () => {};
}
