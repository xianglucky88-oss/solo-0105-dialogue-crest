export function render(audio, scale) {
  return {...audio,samples:audio.samples.map(value=>value*scale)};
}
