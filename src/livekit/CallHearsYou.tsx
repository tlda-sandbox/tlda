import { useCallback, useSyncExternalStore, type RefObject } from 'react'
import { isRecording, isVoiceTextarea, onRecordingChange, onVoiceTargetChange } from '../voice.mjs'
import { getCall, subscribeCall } from './callConnection'
import { callIdentity } from './callIdentity'
import { whoHears } from './callWords'
import { getLiveSession, subscribeLiveSession, toggleMute } from './liveSession'
import './CallButton.css'

function subscribeDictation(listener: () => void) {
  const stop = [onRecordingChange(listener), onVoiceTargetChange(listener)]
  return () => { for (const unsubscribe of stop) unsubscribe() }
}

/**
 * On the message box you are dictating into, while the call's microphone is on:
 * the people in the call hear it too. Dictating never mutes the call, so this
 * says so, and pressing it mutes.
 */
export function CallHearsYou({ inputRef }: { inputRef: RefObject<HTMLTextAreaElement | null> }) {
  const session = useSyncExternalStore(subscribeLiveSession, getLiveSession)
  const call = useSyncExternalStore(subscribeCall, getCall)
  const dictatingHere = useSyncExternalStore(subscribeDictation, useCallback(() => isRecording() && isVoiceTextarea(inputRef.current), [inputRef]))
  if (!dictatingHere || session.status !== 'connected' || session.muteIntent || !session.micOn) return null
  const me = callIdentity()
  const others = call.people.filter(person => person.identity !== me).map(person => person.name)
  if (!others.length) return null
  return (
    <button type="button" className="call-hears-you" title="Mute the call and keep dictating" onClick={toggleMute}>{whoHears(others)}</button>
  )
}
