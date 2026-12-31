/** A mono 16-bit WAV of samples in [-1, 1]. */
export function waveformFile(waveform, sampleRate) {
  const dataSize = waveform.length * 2
  const bytes = new ArrayBuffer(44 + dataSize)
  const view = new DataView(bytes)
  const writeTag = (offset, tag) => {
    for (let index = 0; index < tag.length; index++) view.setUint8(offset + index, tag.charCodeAt(index))
  }
  writeTag(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeTag(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeTag(36, 'data')
  view.setUint32(40, dataSize, true)
  waveform.forEach((sample, index) => {
    const value = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)))
    view.setInt16(44 + index * 2, value, true)
  })
  return new Blob([bytes], { type: 'audio/wav' })
}
