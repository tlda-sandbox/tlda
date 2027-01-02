// Parse a YAML file's text, doing the work only when the text has changed.
//
// The daemon reads daemon.yaml for nearly every request, and parsing it took 7%
// of its time on the Mini (2027-01-02) although it had not changed. The file is
// still read each time, and compared by its text, so an edit counts at once. A
// caller gets its own copy and may change it.
import { parse } from 'yaml'

const last = new Map() // file -> { text, value }

export function parseYamlFileText(file, text) {
  let entry = last.get(file)
  if (entry?.text !== text) {
    entry = { text, value: parse(text) }
    last.set(file, entry)
  }
  return structuredClone(entry.value)
}
