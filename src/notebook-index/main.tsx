import { createRoot } from 'react-dom/client'
import '../themes.css'
import '../overlays/ShadowHistoryOverlay.css'
import './NotebookIndex.css'
import { NotebookIndex } from './NotebookIndex'

createRoot(document.getElementById('root')!).render(<NotebookIndex />)
