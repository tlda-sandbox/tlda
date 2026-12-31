import { getDeviceId, getHumanId, getHumanName } from '../fleet/fleet-data.mjs'

/** One person on one device: a second tab is the same, another machine is not. */
export function callIdentity() {
  return [getHumanId() || 'anon', getDeviceId() || 'device']
    .join('--')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .slice(0, 120)
}

export function callName() {
  return getHumanName() || getHumanId() || 'viewer'
}
