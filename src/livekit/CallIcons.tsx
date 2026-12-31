const icon = { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const
export const MicrophoneIcon = ({ off }: { off: boolean }) => <svg {...icon}><rect x="9" y="3.5" width="6" height="11" rx="3" /><path d="M5.8 11.5a6.2 6.2 0 0 0 12.4 0M12 17.7v2.8" />{off && <path d="M4.5 4.5l15 15" />}</svg>
export const CameraIcon = ({ off = false }: { off?: boolean }) => <svg {...icon}><rect x="3.5" y="7" width="11.5" height="10" rx="2.2" /><path d="m15 10.5 5-2.7v8.4l-5-2.7" />{off && <path d="M4.5 4.5l15 15" />}</svg>
export const PageIcon = () => <svg {...icon}><path d="M6.5 3.5h7.5l4 4v13H6.5z" /><path d="M9.5 11h5.5M9.5 14h5.5M9.5 17h3.5" /></svg>
export const MoreIcon = () => <svg {...icon} width="10" height="10" viewBox="0 0 10 10"><path d="m2.5 4 2.5 2.5L7.5 4" strokeWidth={1.4} /></svg>
export const MutedMark = () => <span role="img" aria-label="muted" title="Muted" className="call-muted-mark"><MicrophoneIcon off /></span>
