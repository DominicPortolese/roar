import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './roar.css'
import Roar from './Roar.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Roar />
  </StrictMode>,
)
