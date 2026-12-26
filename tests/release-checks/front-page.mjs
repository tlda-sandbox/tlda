// The chat on tlda's front page, the list of projects, is the same chat as in a
// document, so it has to pass the same steps.
import { createDocument } from './app-copy.mjs'
import * as doesWhatYouAsk from './chat-does-what-you-ask.mjs'
import * as holdsStill from './chat-holds-still.mjs'
import * as staysAtTheEnd from './chat-stays-at-the-end.mjs'

export const id = 'front'
export const title = 'The chat on the front page does what the chat in a document does'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: holdsStill.SETTINGS.standard }

export async function prepare(options) {
  // With only one project, the front page goes straight to it.
  await createDocument(options.copy.origin, 'kitchen-notes')
  const prepared = await doesWhatYouAsk.prepare(options)
  // It opens a chat with whoever spoke last.
  await prepared.people.helperSays(prepared.people.passage().text)
  return prepared
}

// These change a panel on a canvas, which this page doesn't have.
const skip = ['pointing a chat at someone else', 'a name dropped on a chat', 'you switch to another chat']

export async function run(options) {
  for (const check of [doesWhatYouAsk, staysAtTheEnd, holdsStill]) await check.run({ ...options, place: 'the front page', skip })
}
