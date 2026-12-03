import {wave} from '../domain/wave.js';
export function setSource(player,buffer) {
  if(player.dataset.url) URL.revokeObjectURL(player.dataset.url);
  const url=URL.createObjectURL(new Blob([buffer],{type:'audio/wav'})); player.src=url; player.dataset.url=url;
}
export function sourceAudio(player,audio){setSource(player,wave(audio));}
export function clearSource(player){if(player.dataset.url) URL.revokeObjectURL(player.dataset.url);delete player.dataset.url;player.removeAttribute('src');player.load();}
