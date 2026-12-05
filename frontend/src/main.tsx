import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { Boundary } from './Boundary.tsx'
import { logCaught } from './failwords.ts'
import { addressWithoutToken } from './tokenurl.ts'
const bare = addressWithoutToken(location.href); if (bare !== null) history.replaceState(history.state, '', bare)
// Bug 577: a part of the page that fails while drawing shows what failed in its place; anything else takes only the page's last-resort Boundary
createRoot(document.getElementById('root')!, { onCaughtError: logCaught }).render(<StrictMode><Boundary area="page"><App /></Boundary></StrictMode>)
