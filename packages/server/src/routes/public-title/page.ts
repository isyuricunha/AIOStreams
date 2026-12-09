import { createHash } from 'node:crypto';
import type { PublicTitle } from './metadata.js';

const escape = (value: string | number) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!
  );
const shareScript =
  "document.getElementById('share').addEventListener('click',async()=>{const u=document.getElementById('share-url');const s=document.getElementById('share-status');try{if(navigator.share){await navigator.share({title:document.title,url:u.value});return}await navigator.clipboard.writeText(u.value);s.textContent='Link copiado.'}catch(e){if(e.name==='AbortError')return;u.hidden=false;u.focus();u.select();s.textContent='Copie o link selecionado.'}})";
export const publicTitleCsp =
  "default-src 'none'; img-src https://images.metahub.space; style-src 'unsafe-inline'; script-src 'sha256-" +
  createHash('sha256').update(shareScript).digest('base64') +
  "'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";
const css = `*{box-sizing:border-box}html{color-scheme:dark}body{margin:0;background:#0c0d11;color:#f7f7f9;font:16px/1.55 system-ui,sans-serif}header,main,footer{max-width:1120px;margin:auto;padding:24px}header{position:relative;z-index:2;display:flex;align-items:center;justify-content:space-between;gap:16px}.brand{font-size:1.35rem;font-weight:750;letter-spacing:.04em}.quiet{color:#b8bac5;font-size:.875rem}.backdrop{position:absolute;inset:0 0 auto;width:100%;height:min(74vh,680px);object-fit:cover;opacity:.52;pointer-events:none}.fade{position:absolute;inset:0 0 auto;height:min(74vh,680px);background:linear-gradient(0deg,#0c0d11,transparent 80%),linear-gradient(90deg,#0c0d11d9,transparent);pointer-events:none}main{position:relative;padding-top:clamp(32px,9vw,105px)}.hero{display:grid;grid-template-columns:180px 1fr;gap:36px;align-items:end}.poster{width:100%;aspect-ratio:2/3;object-fit:cover;border-radius:12px;background:#20222a;box-shadow:0 12px 40px #0008}h1{font-size:clamp(2rem,5vw,4rem);line-height:1.05;margin:8px 0 18px;letter-spacing:-.04em}h2{font-size:1.25rem;margin:0 0 16px}.meta{display:flex;flex-wrap:wrap;gap:8px 18px;color:#dddde5;font-size:.92rem}.description{max-width:760px;color:#e2e2ea;white-space:pre-line}.actions{display:flex;flex-wrap:wrap;gap:12px;margin-top:24px}a,button{font:inherit}a.button,button{display:inline-flex;align-items:center;justify-content:center;min-height:46px;padding:10px 20px;border:1px solid #ffffff26;border-radius:9px;text-decoration:none;cursor:pointer;font-weight:650;background:#f5f5fa;color:#11121a}button{background:#242631;color:#fff}a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible{outline:3px solid #a9baff;outline-offset:4px}section{margin-top:44px;border-top:1px solid #ffffff19;padding-top:24px}details{background:#15171e;border:1px solid #ffffff14;border-radius:10px;margin:8px 0;padding:12px 18px}summary{cursor:pointer;font-weight:650}ol{margin:14px 0 0;padding:0;list-style:none}li{display:flex;gap:16px;padding:9px 0;border-top:1px solid #ffffff12}li span:first-child{min-width:3ch;color:#b8bac5}input{width:100%;padding:10px;margin-top:12px;color:inherit;background:#15171e;border:1px solid #747783;border-radius:5px}footer{color:#aaaebc;font-size:.85rem;margin-top:36px}@media(max-width:600px){header,main,footer{padding-left:20px;padding-right:20px}.hero{grid-template-columns:1fr;gap:18px}.poster{max-width:124px}.backdrop,.fade{height:470px}.actions>*{flex:1}.hero h1{margin-top:4px}}`;
function shell(title: string, head: string, body: string) {
  return (
    '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    escape(title) +
    '</title><meta name="robots" content="noindex, nofollow">' +
    head +
    '<style>' +
    css +
    '</style></head><body>' +
    body +
    '</body></html>'
  );
}
export function renderUnavailable(message: string) {
  return shell(
    'Venaryo',
    '',
    '<main><h1>' + escape(message) + '</h1><p class="quiet">Venaryo</p></main>'
  );
}
export function renderTitle(
  title: PublicTitle,
  canonical: string,
  itemId: string
) {
  if (!/^[0-9a-f]{32}$/.test(itemId)) throw Error('Invalid title identity');
  const e = escape;
  const name = title.title + ' | Venaryo';
  const description = title.description ?? title.title;
  const meta = (property: string, content: string) =>
    '<meta property="' + property + '" content="' + e(content) + '">';
  const head =
    '<link rel="canonical" href="' +
    e(canonical) +
    '">' +
    '<meta name="description" content="' +
    e(description) +
    '">' +
    meta('og:title', title.title) +
    meta('og:description', description) +
    meta('og:url', canonical) +
    meta('og:type', 'website') +
    meta('og:site_name', 'Venaryo') +
    (title.poster ? meta('og:image', title.poster) : '') +
    '<meta name="twitter:card" content="summary">';
  const seasonGroups = new Map<number, typeof title.episodes>();
  for (const episode of title.episodes) {
    const group = seasonGroups.get(episode.season) ?? [];
    group.push(episode);
    seasonGroups.set(episode.season, group);
  }
  const episodes = Array.from(
    seasonGroups,
    ([season, group], i) =>
      '<details' +
      (i === 0 ? ' open' : '') +
      '><summary>' +
      (season === 0 ? 'Especiais' : 'Temporada ' + season) +
      ' · ' +
      group.length +
      '</summary><ol>' +
      group
        .map(
          (ep) =>
            '<li><span>' +
            ep.episode +
            '</span><span>' +
            e(ep.title || 'Episódio ' + ep.episode) +
            '</span></li>'
        )
        .join('') +
      '</ol></details>'
  ).join('');
  return shell(
    name,
    head,
    (title.background
      ? '<img class="backdrop" src="' +
        e(title.background) +
        '" alt="" referrerpolicy="no-referrer"><div class="fade"></div>'
      : '') +
      '<header><span class="brand">Venaryo</span><span class="quiet">Informações do título</span></header><main><div class="hero">' +
      (title.poster
        ? '<img class="poster" src="' +
          e(title.poster) +
          '" alt="" width="180" height="270" referrerpolicy="no-referrer">'
        : '<div aria-hidden="true"></div>') +
      '<div><p class="quiet">' +
      (title.key.kind === 'movie' ? 'Filme' : 'Série') +
      '</p><h1>' +
      e(title.title) +
      '</h1><div class="meta">' +
      [
        title.year,
        title.runtime,
        title.certification,
        title.rating && 'IMDb ' + title.rating + '/10',
      ]
        .filter(Boolean)
        .map((v) => '<span>' + e(v!) + '</span>')
        .join('') +
      '</div>' +
      (title.description
        ? '<p class="description">' + e(title.description) + '</p>'
        : '') +
      (title.genres.length
        ? '<p class="quiet">' + e(title.genres.join(' · ')) + '</p>'
        : '') +
      '<div class="actions"><a class="button" href="/jellyfin/web/?venaryoTitle=' +
      itemId +
      '">Entrar para assistir</a><button id="share" type="button">Compartilhar</button></div>' +
      '<input id="share-url" aria-label="Link do título" readonly hidden value="' +
      e(canonical) +
      '"><p class="quiet" id="share-status" role="status"></p><p class="quiet">A reprodução requer uma conta autorizada.</p></div></div>' +
      (title.cast.length
        ? '<section><h2>Elenco</h2><p>' +
          e(title.cast.join(' · ')) +
          '</p></section>'
        : '') +
      (episodes
        ? '<section><h2>Temporadas e episódios</h2>' +
          episodes +
          (title.truncated
            ? '<p class="quiet">Lista parcial de episódios.</p>'
            : '') +
          '</section>'
        : '') +
      '</main><footer>Metadados: Cinemeta / IMDb. A disponibilidade de reprodução depende da sua conta.</footer><script>' +
      shareScript +
      '</script>'
  );
}
