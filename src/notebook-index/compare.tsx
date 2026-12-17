import { createRoot } from 'react-dom/client'
import '../themes.css'
import './NotebookIndex.css'
import { NotebookCompare } from './NotebookCompare'

createRoot(document.getElementById('root')!).render(<NotebookCompare />)
