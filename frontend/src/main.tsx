import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { addressWithoutToken } from './tokenurl.ts'
const bare = addressWithoutToken(location.href); if (bare !== null) history.replaceState(history.state, '', bare)
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
