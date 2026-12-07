'use strict';

const shorts = {
  afterglow: [
    '01',
    'Afterglow',
    'A low sun drifts above ridges of dusty rose. The nearer hills move against the distant ones.',
  ],
  tide: [
    '02',
    'Tide Studies',
    'A pale moon hangs over teal waves. Thin crests rise and fall out of step, like lines on a sounding chart.',
  ],
  meridian: [
    '03',
    'Meridian',
    'A ringed planet glides beyond indigo hills. As it moves, pinpricks of starlight brighten and fade.',
  ],
};
const video = document.querySelector('#screen');
const controls = Array.from(document.querySelectorAll('button[data-film]'));
const error = document.querySelector('#media-error');
const transport = document.querySelector('#transport');
let selected = 'afterglow';
const positions = new Map(); // Ephemeral by design: never store a viewer's history.

function syncFilmButtons() {
  for (const button of controls) {
    const key = button.dataset.film;
    const here = key === selected;
    const seconds = Math.floor(positions.get(key) ?? 0);
    button.setAttribute('aria-pressed', String(here));
    const note = button.querySelector('.selected-word');
    note.textContent = here
      ? 'Selected'
      : seconds
        ? 'Resume 0:' + String(seconds).padStart(2, '0')
        : '';
  }
}

function syncTransport() {
  transport.textContent = video.ended
    ? 'Replay short'
    : video.paused
      ? 'Play short'
      : 'Pause short';
}
transport.addEventListener('click', async () => {
  if (!video.paused) {
    video.pause();
    return;
  }
  try {
    await video.play();
  } catch (issue) {
    if (issue.name !== 'AbortError') error.hidden = false;
  }
});
for (const event of ['play', 'pause', 'ended', 'emptied'])
  video.addEventListener(event, syncTransport);
transport.hidden = false;
document.querySelector('.film-list').hidden = false;

function chooseShort(key) {
  if (key === selected || !Object.hasOwn(shorts, key)) return;
  const [number, title, synopsis] = shorts[key];
  if (video.readyState > 0 && Number.isFinite(video.duration)) {
    if (
      !video.ended &&
      video.currentTime >= 1 &&
      video.currentTime < video.duration - 0.25
    )
      positions.set(selected, video.currentTime);
    else positions.delete(selected);
  }
  selected = key;
  video.pause();
  error.hidden = true;
  const src = './media/' + key + '.mp4';
  video.poster = './media/' + key + '.webp';
  video.querySelector('source').setAttribute('src', src);
  video.setAttribute('aria-label', title + ', silent animated short');
  document.querySelector('#direct-film').setAttribute('href', src);
  document.querySelector('#catalog-no').textContent = 'Short no. ' + number;
  document.querySelector('#feature-title').textContent = title;
  document.querySelector('#synopsis').textContent = synopsis;
  syncFilmButtons();
  video.load();
}
video.addEventListener('loadedmetadata', () => {
  const position = positions.get(selected);
  if (position > 0 && position < video.duration) video.currentTime = position;
});
syncFilmButtons();
controls.forEach((button) =>
  button.addEventListener('click', () => chooseShort(button.dataset.film))
);
video.addEventListener('error', () => {
  error.hidden = false;
});
video.querySelector('source').addEventListener('error', () => {
  error.hidden = false;
});
